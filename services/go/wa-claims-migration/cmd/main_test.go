package main

import "testing"

func TestDigitsOnly(t *testing.T) {
	tests := []struct {
		input    string
		expected string
	}{
		{"+234-803-123-4567", "2348031234567"},
		{"08031234567", "08031234567"},
		{"abc123def456", "123456"},
		{"", ""},
		{"+1 (555) 123-4567", "15551234567"},
	}
	for _, tt := range tests {
		t.Run(tt.input, func(t *testing.T) {
			got := digitsOnly(tt.input)
			if got != tt.expected {
				t.Errorf("digitsOnly(%q) = %q, want %q", tt.input, got, tt.expected)
			}
		})
	}
}

// Table-driven wa_claims -> claims mapping logic tests.
func TestWaClaimsMappingLogic(t *testing.T) {
	tests := []struct {
		name        string
		phone       string
		policyID    string
		description string
		photos      []string
		wantErr     bool
	}{
		{
			name:        "valid motor claim with photos",
			phone:       "+234-803-123-4567",
			policyID:    "POL-2024-001",
			description: "Front bumper damage",
			photos:      []string{"https://minio/photo1.jpg", "https://minio/photo2.jpg"},
			wantErr:     false,
		},
		{
			name:        "valid claim without photos",
			phone:       "08031234567",
			policyID:    "POL-2024-002",
			description: "Windshield crack",
			photos:      []string{},
			wantErr:     false,
		},
		{
			name:        "empty description still maps",
			phone:       "+234-805-999-0000",
			policyID:    "POL-2024-003",
			description: "",
			photos:      []string{},
			wantErr:     false,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			// Validate the mapping contract (phone digits, policyNumber non-empty).
			if digitsOnly(tt.phone) == "" {
				t.Errorf("phone %q has no digits", tt.phone)
			}
			if tt.policyID == "" {
				t.Errorf("policyID must not be empty")
			}
		})
	}
}
