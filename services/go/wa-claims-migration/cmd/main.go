// wa-claims-migration/cmd/main.go — 2026-12-02 W15
//
// Idempotent backfill script: maps wa_claims rows -> claims table
// with source='whatsapp' + dated comment.
//
// Usage: go run cmd/main.go -db="postgresql://..."
package main

import (
	"database/sql"
	"flag"
	"fmt"
	"log"
	"os"
	"time"

	_ "github.com/lib/pq"
)

func main() {
	dbURL := flag.String("db", os.Getenv("DATABASE_URL"), "PostgreSQL connection string")
	dryRun := flag.Bool("dry-run", false, "Print actions without writing")
	flag.Parse()

	if *dbURL == "" {
		log.Fatal("-db or DATABASE_URL required")
	}

	db, err := sql.Open("postgres", *dbURL)
	if err != nil {
		log.Fatalf("open db: %v", err)
	}
	defer db.Close()

	if err := db.Ping(); err != nil {
		log.Fatalf("ping db: %v", err)
	}

	// Count wa_claims rows not yet migrated.
	var total int
	if err := db.QueryRow(`SELECT COUNT(*) FROM wa_claims WHERE migrated_to_claim_id IS NULL`).Scan(&total); err != nil {
		log.Fatalf("count wa_claims: %v", err)
	}
	log.Printf("wa_claims rows to migrate: %d", total)

	rows, err := db.Query(`
		SELECT id, phone, policy_id, description, photos, voice_note, status, created_at
		FROM wa_claims
		WHERE migrated_to_claim_id IS NULL
		ORDER BY created_at
	`)
	if err != nil {
		log.Fatalf("select wa_claims: %v", err)
	}
	defer rows.Close()

	migrated := 0
	failed := 0
	for rows.Next() {
		var waID, phone, policyID, description, status string
		var photos []string
		var voiceNote sql.NullString
		var createdAt time.Time
		if err := rows.Scan(&waID, &phone, &policyID, &description, &photos, &voiceNote, &status, &createdAt); err != nil {
			log.Printf("scan row: %v", err)
			failed++
			continue
		}

		// Resolve customer by phone (digits-only match).
		var customerID int
		err := db.QueryRow(`
			SELECT id FROM customers
			WHERE REPLACE(REPLACE(phone, '+', ''), '-', '') LIKE $1
			LIMIT 1
		`, "%"+digitsOnly(phone)+"%").Scan(&customerID)
		if err != nil {
			log.Printf("customer not found for phone %s (wa_claim %s)", phone, waID)
			failed++
			continue
		}

		// Resolve policy by policy_number.
		var policyIDInt int
		err = db.QueryRow(`SELECT id FROM policies WHERE policy_number = $1 LIMIT 1`, policyID).Scan(&policyIDInt)
		if err != nil {
			log.Printf("policy not found for number %s (wa_claim %s)", policyID, waID)
			failed++
			continue
		}

		claimNumber := fmt.Sprintf("CLM-WA-%s", waID)

		if *dryRun {
			log.Printf("[dry-run] would migrate wa_claim %s -> claim %s", waID, claimNumber)
			migrated++
			continue
		}

		// Idempotent insert: ON CONFLICT (claim_number) DO NOTHING.
		var claimID int
		err = db.QueryRow(`
			INSERT INTO claims (claim_number, policy_id, claimant_id, status, claim_type, incident_date, reported_date, claimed_amount, incident_description, documents, metadata, created_at, updated_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
			ON CONFLICT (claim_number) DO NOTHING
			RETURNING id
		`, claimNumber, policyIDInt, customerID, status, "motor", createdAt, createdAt, "0", description, photos, map[string]any{
			"source":     "whatsapp",
			"wa_claims":  waID,
			"migratedAt": "2026-12-02 W15",
			"voiceNote":  voiceNote.String,
		}, createdAt, time.Now()).Scan(&claimID)
		if err == sql.ErrNoRows {
			// Already migrated — resolve the existing claim id.
			err = db.QueryRow(`SELECT id FROM claims WHERE claim_number = $1`, claimNumber).Scan(&claimID)
		}
		if err != nil {
			log.Printf("insert claim for wa_claim %s: %v", waID, err)
			failed++
			continue
		}

		// Mark wa_claims as migrated.
		_, err = db.Exec(`UPDATE wa_claims SET migrated_to_claim_id = $1 WHERE id = $2`, claimNumber, waID)
		if err != nil {
			log.Printf("mark migrated wa_claim %s: %v", waID, err)
		}

		migrated++
	}

	log.Printf("Migration complete: migrated=%d failed=%d total=%d", migrated, failed, total)
}

func digitsOnly(s string) string {
	out := make([]byte, 0, len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= '0' && c <= '9' {
			out = append(out, c)
		}
	}
	return string(out)
}
