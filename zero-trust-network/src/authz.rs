//! authz.rs — REAL JWT validation + Permify authorization caching for the
//! zero-trust edge (W4-B item 3, 2026-11-30).
//!
//! REPLACES the audited fail-open stubs in main.rs:
//!   - `validate_jwt_token` accepted ANY Bearer token (returned
//!     ("unknown","default",["user"]) without touching a key); and
//!   - `permify_check` returned `true` unconditionally ("Fail open").
//! Both are deleted; this module is the only authn/authz path.
//!
//! Design contract (fail-closed, bounded staleness):
//!   - JWT: RS256 signature verified against the Keycloak realm JWKS
//!     (alg PINNED — no alg-confusion), exp/iss enforced (aud enforced
//!     when AUTHZ_REQUIRED_AUDIENCE is set). JWKS is cached
//!     JWKS_TTL_SECONDS; an unknown kid forces ONE refresh before failing.
//!   - Permify: POST /v1/tenants/{tenant}/permissions/check. Results are
//!     cached with SPLIT TTLs — the negative-caching discipline:
//!       ALLOW entries: AUTHZ_POSITIVE_TTL_SECONDS (default 60s)
//!       DENY entries:  AUTHZ_NEGATIVE_TTL_SECONDS (default 5s)
//!     A fresh revocation therefore propagates within NEGATIVE_TTL at the
//!     worst; a fresh grant within POSITIVE_TTL (operators needing faster
//!     grant pickup lower POSITIVE_TTL, trading Permify load).
//!   - Permify outage: a request with NO live cache entry is DENIED
//!     (503 at the middleware — fail-closed); a LIVE cache entry is
//!     served for its TTL (bounded staleness — the documented tradeoff:
//!     full unavailability can never extend an authorization past its
//!     TTL).

use actix_web::middleware::Next;
use actix_web::{
    body::MessageBody,
    dev::{ServiceRequest, ServiceResponse},
    web, Error, HttpMessage, HttpResponse,
};
use jsonwebtoken::{decode, decode_header, jwk::JwkSet, Algorithm, DecodingKey, Validation};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::env;
use std::sync::Mutex;
use std::time::{Duration, Instant};

// ── Configuration (env, with conservative defaults) ──────────────────────

fn env_dur(key: &str, default_secs: u64) -> Duration {
    env::var(key)
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .map(Duration::from_secs)
        .unwrap_or(Duration::from_secs(default_secs))
}

fn jwks_url() -> String {
    env::var("KEYCLOAK_JWKS_URL").unwrap_or_else(|_| {
        let base = env::var("KEYCLOAK_URL").unwrap_or_else(|_| "http://localhost:8080".into());
        let realm = env::var("KEYCLOAK_REALM").unwrap_or_else(|_| "insureportal".into());
        format!("{}/realms/{}/protocol/openid-connect/certs", base, realm)
    })
}

fn issuer() -> String {
    env::var("KEYCLOAK_ISSUER").unwrap_or_else(|_| {
        let base = env::var("KEYCLOAK_URL").unwrap_or_else(|_| "http://localhost:8080".into());
        let realm = env::var("KEYCLOAK_REALM").unwrap_or_else(|_| "insureportal".into());
        format!("{}/realms/{}", base, realm)
    })
}

// ── Claims ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Claims {
    pub sub: String,
    #[serde(default)]
    pub iss: String,
    #[serde(default)]
    pub aud: serde_json::Value, // string OR array in Keycloak tokens
    #[serde(default)]
    pub exp: u64,
    #[serde(default)]
    pub realm_access: Option<RealmAccess>,
    /// Platform tenant claim (server/_core/context.ts reads the same one).
    #[serde(default)]
    pub tenant: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RealmAccess {
    #[serde(default)]
    pub roles: Vec<String>,
}

/// What a validated request carries downstream.
#[derive(Debug, Clone)]
pub struct AuthContext {
    pub user_id: String,
    pub tenant: String,
    pub roles: Vec<String>,
}

// ── JWT validator with JWKS cache ────────────────────────────────────────

struct JwksCache {
    keys: Option<JwkSet>,
    fetched_at: Instant,
}

pub struct JwtValidator {
    cache: Mutex<JwksCache>,
    client: reqwest::Client,
}

impl JwtValidator {
    pub fn new() -> Self {
        JwtValidator {
            cache: Mutex::new(JwksCache {
                keys: None,
                fetched_at: Instant::now() - Duration::from_secs(3600),
            }),
            client: reqwest::Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap_or_default(),
        }
    }

    async fn jwks(&self, force_refresh: bool) -> Result<JwkSet, String> {
        let ttl = env_dur("JWKS_TTL_SECONDS", 300);
        {
            let c = self.cache.lock().map_err(|_| "jwks cache lock poisoned")?;
            if !force_refresh {
                if let Some(keys) = &c.keys {
                    if c.fetched_at.elapsed() < ttl {
                        return Ok(keys.clone());
                    }
                }
            }
        }
        let url = jwks_url();
        let resp = self
            .client
            .get(&url)
            .send()
            .await
            .map_err(|e| format!("JWKS fetch failed ({url}): {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("JWKS fetch failed ({url}): HTTP {}", resp.status()));
        }
        let keys: JwkSet = resp
            .json()
            .await
            .map_err(|e| format!("JWKS parse failed: {e}"))?;
        let mut c = self.cache.lock().map_err(|_| "jwks cache lock poisoned")?;
        c.keys = Some(keys.clone());
        c.fetched_at = Instant::now();
        Ok(keys)
    }

    /// Validate a Bearer token. RS256 only; iss + exp enforced; audience
    /// enforced when AUTHZ_REQUIRED_AUDIENCE is set.
    pub async fn validate(&self, auth_header: &str) -> Result<AuthContext, String> {
        let token = auth_header
            .strip_prefix("Bearer ")
            .ok_or_else(|| "missing bearer token".to_string())?;
        let header = decode_header(token).map_err(|e| format!("malformed JWT header: {e}"))?;
        if header.alg != Algorithm::RS256 {
            return Err(format!("disallowed alg {:?} (RS256 only)", header.alg));
        }
        let kid = header.kid.ok_or("JWT header has no kid")?;

        // First try cached keys; on unknown kid force exactly one refresh
        // (key rotation), then fail.
        let mut keys = self.jwks(false).await?;
        if keys.find(&kid).is_none() {
            keys = self.jwks(true).await?;
        }
        let jwk = keys.find(&kid).ok_or("unknown signing key (kid)")?;
        let key = DecodingKey::from_jwk(jwk).map_err(|e| format!("bad JWK: {e}"))?;

        let mut validation = Validation::new(Algorithm::RS256);
        validation.set_issuer(&[issuer()]);
        if let Ok(aud) = env::var("AUTHZ_REQUIRED_AUDIENCE") {
            if !aud.is_empty() {
                validation.set_audience(&[aud]);
            }
        } else {
            validation.validate_aud = false; // Keycloak default tokens carry azp, not aud
        }
        let data = decode::<Claims>(token, &key, &validation)
            .map_err(|e| format!("JWT validation failed: {e}"))?;
        let claims = data.claims;
        Ok(AuthContext {
            user_id: claims.sub,
            tenant: claims.tenant.unwrap_or_else(|| "default".to_string()),
            roles: claims.realm_access.map(|r| r.roles).unwrap_or_default(),
        })
    }
}

// ── Permify authorizer with split-TTL cache (fail-closed) ────────────────

#[derive(Clone, Copy, PartialEq)]
enum Decision {
    Allow,
    Deny,
}

struct CacheEntry {
    decision: Decision,
    expires_at: Instant,
}

pub struct PermifyAuthorizer {
    base_url: String,
    tenant_id: String,
    client: reqwest::Client,
    cache: Mutex<HashMap<String, CacheEntry>>,
}

#[derive(Deserialize)]
struct PermifyCheckResponse {
    can: String,
}

impl PermifyAuthorizer {
    /// `base_url` empty → construction FAILS (the old stub "permissive
    /// when unconfigured" is gone: an edge with no authz backend is a
    /// deployment error, surfaced loudly at startup).
    pub fn new(base_url: String, tenant_id: String) -> Result<Self, String> {
        if base_url.is_empty() {
            return Err("PERMIFY_ADDR is required (fail-closed: no authz backend configured)".into());
        }
        Ok(PermifyAuthorizer {
            base_url,
            tenant_id,
            client: reqwest::Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap_or_default(),
            cache: Mutex::new(HashMap::new()),
        })
    }

    fn cache_key(&self, entity_type: &str, entity_id: &str, permission: &str, user_id: &str) -> String {
        format!(
            "{}|{}|{}|{}|{}|{}",
            self.tenant_id, entity_type, entity_id, permission, "user", user_id
        )
    }

    /// Check with the split-TTL discipline documented in the module header.
    /// Returns Ok(true/false) or Err on OUTAGE WITHOUT a live cache entry
    /// (caller maps Err → 503, never a silent allow/deny default).
    pub async fn check(
        &self,
        entity_type: &str,
        entity_id: &str,
        permission: &str,
        user_id: &str,
    ) -> Result<bool, String> {
        let key = self.cache_key(entity_type, entity_id, permission, user_id);
        {
            let cache = self.cache.lock().map_err(|_| "authz cache lock poisoned")?;
            if let Some(e) = cache.get(&key) {
                if Instant::now() < e.expires_at {
                    return Ok(e.decision == Decision::Allow);
                }
            }
        }

        let url = format!(
            "{}/v1/tenants/{}/permissions/check",
            self.base_url, self.tenant_id
        );
        let body = serde_json::json!({
            "entity": { "type": entity_type, "id": entity_id },
            "permission": permission,
            "subject": { "type": "user", "id": user_id },
        });
        let resp = self
            .client
            .post(&url)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("permify unreachable (fail-closed, no live cache): {e}"))?;
        if !resp.status().is_success() {
            return Err(format!(
                "permify check failed (fail-closed): HTTP {}",
                resp.status()
            ));
        }
        let parsed: PermifyCheckResponse = resp
            .json()
            .await
            .map_err(|e| format!("permify response parse failed: {e}"))?;
        let allow = parsed.can == "RESULT_ALLOWED";

        // Split TTL: denies live SHORT (fast revocation propagation),
        // allows live longer (load reduction). See module header.
        let ttl = if allow {
            env_dur("AUTHZ_POSITIVE_TTL_SECONDS", 60)
        } else {
            env_dur("AUTHZ_NEGATIVE_TTL_SECONDS", 5)
        };
        let mut cache = self.cache.lock().map_err(|_| "authz cache lock poisoned")?;
        // Bounded cache: drop expired entries when large (simple,
        // documented; an exact LRU is unnecessary at this cardinality).
        if cache.len() > 100_000 {
            cache.retain(|_, e| Instant::now() < e.expires_at);
        }
        cache.insert(
            key,
            CacheEntry {
                decision: if allow { Decision::Allow } else { Decision::Deny },
                expires_at: Instant::now() + ttl,
            },
        );
        Ok(allow)
    }
}

// ── Route → authorization-resource mapping ────────────────────────────────

/// Maps an edge route to (entity_type, permission). Entity ids on this
/// edge are route-level (no per-row ids in these handlers); per-entity
/// checks happen at the API layer behind the edge.
fn resource_for(path: &str) -> Option<(&'static str, &'static str)> {
    if path.starts_with("/api/v1/policy/") {
        Some(("policy", "view"))
    } else if path.starts_with("/api/v1/mesh/") {
        Some(("organization", "view"))
    } else {
        None
    }
}

/// actix-web middleware: Bearer JWT → validated AuthContext → Permify
/// check → handler. Fail-closed at every step:
///   no/invalid token → 401; authz deny → 403; permify outage without a
///   live cache entry → 503. `/health` stays open (kubelet probes).
pub async fn authz_middleware(
    req: ServiceRequest,
    next: Next<impl MessageBody>,
) -> Result<ServiceResponse<impl MessageBody>, Error> {
    if req.path() == "/health" {
        return next.call(req).await;
    }

    let validator = req
        .app_data::<web::Data<JwtValidator>>()
        .cloned()
        .ok_or_else(|| actix_web::error::ErrorInternalServerError("JwtValidator not configured"))?;
    let authorizer = req
        .app_data::<web::Data<PermifyAuthorizer>>()
        .cloned()
        .ok_or_else(|| actix_web::error::ErrorInternalServerError("PermifyAuthorizer not configured"))?;

    let auth_header = req
        .headers()
        .get("Authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    let auth = match validator.validate(&auth_header).await {
        Ok(a) => a,
        Err(msg) => {
            return Ok(req.into_response(
                HttpResponse::Unauthorized()
                    .json(serde_json::json!({ "error": msg }))
                    .map_into_right_body(),
            ));
        }
    };

    if let Some((entity_type, permission)) = resource_for(req.path()) {
        // Route-level entity id: the path's last segment (these endpoints
        // have no per-row ids; see resource_for).
        let entity_id = req.path().rsplit('/').next().unwrap_or("default");
        match authorizer
            .check(entity_type, entity_id, permission, &auth.user_id)
            .await
        {
            Ok(true) => {}
            Ok(false) => {
                return Ok(req.into_response(
                    HttpResponse::Forbidden()
                        .json(serde_json::json!({ "error": "forbidden by authorization policy" }))
                        .map_into_right_body(),
                ));
            }
            Err(msg) => {
                return Ok(req.into_response(
                    HttpResponse::ServiceUnavailable()
                        .json(serde_json::json!({ "error": msg }))
                        .map_into_right_body(),
                ));
            }
        }
    }

    req.extensions_mut().insert(auth);
    next.call(req).await.map(|res| res.map_into_left_body())
}
