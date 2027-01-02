use std::{collections::BTreeMap, sync::Arc};

use axum::{
    Extension, Json,
    extract::{Path, RawQuery, State},
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE, URL_SAFE_NO_PAD},
};
use p256::{
    ecdsa::{Signature, VerifyingKey, signature::Verifier},
    pkcs8::{DecodePublicKey, EncodePublicKey, LineEnding},
};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use tokio::task::spawn_blocking;
use uuid::Uuid;

use super::{
    BusinessError, BusinessResult, RequestPrincipal, VerifiedActor, canonical_json, gateway,
    json_field_or_empty_obj, now_ms, sha256_hex, verify_live_principal, write_audit_log,
};
use crate::{
    PrincipalKind, Snapshot,
    business::models::{
        AgentTokenRecord, ApprovalChallengeResponse, ApprovalIntentView, ApprovalKeyRecord,
        BaseStateSpec, CancelApprovalRequest, ConfirmApprovalRequest, ConfirmApprovalResponse,
        CreateAgentTokenRequest, CreateAgentTokenResponse, RegisterApprovalKeyRequest,
    },
    jobs::JobScheduler,
};

pub const R2_APPROVAL_TTL_MS: i64 = 120_000;
pub const R3_APPROVAL_TTL_MS: i64 = 60_000;
pub const SALAMI_WINDOW_MS: i64 = 300_000;
pub const SALAMI_AGENT_MAX_DISTINCT_TARGETS: usize = 3;
pub const SALAMI_AGENT_MAX_TOTAL_WRITES: usize = 12;
pub const SALAMI_HUMAN_MAX_DISTINCT_TARGETS: usize = 30;
const DEFAULT_AGENT_TOKEN_TTL_SECS: i64 = 7 * 86_400;
const MAX_AGENT_TOKEN_TTL_SECS: i64 = 90 * 86_400;

/// Canonical message signed by ECDSA P-256 (SHA-256 inside ECDSA) per ADR 0028:
/// `SHA256("vb-approve-v1|" || instance_id || "|" || approval_id || "|" || actor_id || "|" || plan_digest || "|" || base_state_hash || "|" || server_nonce)`
pub fn approval_challenge_message(
    instance_id: &str,
    approval_id: &str,
    actor_user_id: &str,
    plan_digest: &str,
    base_state_hash: &str,
    server_nonce: &str,
) -> String {
    format!(
        "vb-approve-v1|{instance_id}|{approval_id}|{actor_user_id}|{plan_digest}|{base_state_hash}|{server_nonce}"
    )
}

pub fn parse_p256_public_key(
    raw: &str,
) -> BusinessResult<(VerifyingKey, &'static str, String, String, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(BusinessError::bad_request(
            "invalid_public_key",
            "公钥不能为空",
        ));
    }

    let (vk, format) = if trimmed.starts_with("-----BEGIN") {
        let vk = VerifyingKey::from_public_key_pem(trimmed).map_err(|_| {
            BusinessError::bad_request("invalid_public_key", "无效的 P-256 PEM 公钥")
        })?;
        (vk, "spki_pem")
    } else if let Ok(bytes) = hex::decode(trimmed) {
        let vk = VerifyingKey::from_sec1_bytes(&bytes).map_err(|_| {
            BusinessError::bad_request("invalid_public_key", "无效的 P-256 SEC1 Hex 公钥")
        })?;
        (vk, "sec1_hex")
    } else {
        let bytes = STANDARD
            .decode(trimmed)
            .or_else(|_| URL_SAFE_NO_PAD.decode(trimmed))
            .or_else(|_| URL_SAFE.decode(trimmed))
            .map_err(|_| {
                BusinessError::bad_request(
                    "invalid_public_key",
                    "公钥格式必须是 SPKI PEM、SEC1 Hex 或 Base64",
                )
            })?;
        if let Ok(vk) = VerifyingKey::from_sec1_bytes(&bytes) {
            (vk, "sec1_b64")
        } else if let Ok(vk) = VerifyingKey::from_public_key_der(&bytes) {
            (vk, "spki_der_b64")
        } else {
            return Err(BusinessError::bad_request(
                "invalid_public_key",
                "无法解析为有效的 P-256 公钥",
            ));
        }
    };

    let pem = vk
        .to_public_key_pem(LineEnding::LF)
        .map_err(|_| BusinessError::internal())?;
    let uncompressed = vk.to_encoded_point(false);
    let sec1_hex = hex::encode(uncompressed.as_bytes());
    let fingerprint = sha256_hex(uncompressed.as_bytes());
    Ok((vk, format, pem, sec1_hex, fingerprint))
}

pub fn parse_p256_signature(raw: &str) -> BusinessResult<Signature> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(BusinessError::forbidden(
            "invalid_approval_signature",
            "审批签名不能为空",
        ));
    }
    let bytes = hex::decode(trimmed)
        .or_else(|_| STANDARD.decode(trimmed))
        .or_else(|_| URL_SAFE_NO_PAD.decode(trimmed))
        .or_else(|_| URL_SAFE.decode(trimmed))
        .map_err(|_| BusinessError::forbidden("invalid_approval_signature", "无法解码审批签名"))?;
    let sig = if bytes.len() == 64 {
        Signature::from_slice(&bytes)
    } else {
        Signature::from_der(&bytes)
    }
    .map_err(|_| {
        BusinessError::forbidden("invalid_approval_signature", "无效的 ECDSA P-256 签名")
    })?;
    Ok(sig.normalize_s().unwrap_or(sig))
}

pub fn verify_p256_signature(vk: &VerifyingKey, challenge_message: &str, sig: &Signature) -> bool {
    vk.verify(challenge_message.as_bytes(), sig).is_ok()
}

/// Computes deterministic `base_state_hash` over sorted target row revisions + active definition revision
/// + actor's active role grant epoch so ANY concurrent mutation invalidates stale approvals (409).
pub fn compute_base_state_hash(conn: &Connection, spec: &BaseStateSpec) -> BusinessResult<String> {
    let mut targets = spec.targets.clone();
    targets.sort();
    targets.dedup();

    let mut parts = Vec::with_capacity(targets.len() + 2);
    for t in &targets {
        let state = match t.kind.as_str() {
            "member" => conn
                .prepare_cached(
                    "SELECT revision, status, coalesce(owner_employee_id, ''), tier FROM business_members WHERE member_id=?1",
                )?
                .query_row([&t.id], |r| {
                    Ok(format!(
                        "r{}:{}:{}:{}",
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?
                    ))
                })
                .optional()?
                .unwrap_or_else(|| "MISSING".into()),
            "employee" => conn
                .prepare_cached(
                    "SELECT revision, status, role FROM business_employees WHERE employee_id=?1",
                )?
                .query_row([&t.id], |r| {
                    Ok(format!(
                        "r{}:{}:{}",
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?
                    ))
                })
                .optional()?
                .unwrap_or_else(|| "MISSING".into()),
            "service" => conn
                .prepare_cached(
                    "SELECT revision, status, default_capacity FROM business_services WHERE service_id=?1",
                )?
                .query_row([&t.id], |r| {
                    Ok(format!(
                        "r{}:{}:c{}",
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?
                    ))
                })
                .optional()?
                .unwrap_or_else(|| "MISSING".into()),
            "appointment" => conn
                .prepare_cached(
                    "SELECT revision, status, start_at, end_at FROM business_appointments WHERE appointment_id=?1",
                )?
                .query_row([&t.id], |r| {
                    Ok(format!(
                        "r{}:{}:{}-{}",
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, i64>(3)?
                    ))
                })
                .optional()?
                .unwrap_or_else(|| "MISSING".into()),
            "task" => conn
                .prepare_cached("SELECT revision, status FROM business_tasks WHERE task_id=?1")?
                .query_row([&t.id], |r| {
                    Ok(format!("r{}:{}", r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
                })
                .optional()?
                .unwrap_or_else(|| "MISSING".into()),
            "team" => conn
                .prepare_cached("SELECT revision, status FROM business_teams WHERE team_id=?1")?
                .query_row([&t.id], |r| {
                    Ok(format!("r{}:{}", r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
                })
                .optional()?
                .unwrap_or_else(|| "MISSING".into()),
            "member_table" => conn.query_row(
                "SELECT count(*), coalesce(sum(revision), 0), coalesce(max(updated_at), 0) FROM business_members",
                [],
                |r| {
                    Ok(format!(
                        "n{}:sr{}:u{}",
                        r.get::<_, i64>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, i64>(2)?
                    ))
                },
            )?,
            "template_install" => conn.query_row(
                "SELECT count(*), coalesce(max(installed_at), 0) FROM business_template_installs WHERE template_id=?1",
                [&t.id],
                |r| Ok(format!("n{}:at{}", r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
            )?,
            "business_definition" => conn
                .prepare_cached(
                    "SELECT current_revision, length(definition_json), updated_at
                     FROM business_definitions WHERE definition_id=?1",
                )?
                .query_row([&t.id], |r| {
                    Ok(format!(
                        "r{}:len{}:u{}",
                        r.get::<_, i64>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, i64>(2)?
                    ))
                })
                .optional()?
                .unwrap_or_else(|| "MISSING".into()),
            "business_rule" => conn
                .prepare_cached(
                    "SELECT revision, enabled, updated_at FROM business_rules WHERE rule_id=?1",
                )?
                .query_row([&t.id], |r| {
                    Ok(format!(
                        "r{}:en{}:u{}",
                        r.get::<_, i64>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, i64>(2)?
                    ))
                })
                .optional()?
                .unwrap_or_else(|| "MISSING".into()),
            "dynamic_record" => {
                let mut split = t.id.splitn(3, '|');
                if let (Some(sp), Some(obj), Some(rec)) = (split.next(), split.next(), split.next()) {
                    conn.prepare_cached(
                        "SELECT revision, coalesce(deleted_at, 0), updated_at
                         FROM app_records
                         WHERE space_id=?1 AND collection=?2 AND record_id=?3",
                    )?
                    .query_row(params![sp, obj, rec], |r| {
                        Ok(format!(
                            "r{}:d{}:u{}",
                            r.get::<_, i64>(0)?,
                            r.get::<_, i64>(1)?,
                            r.get::<_, i64>(2)?
                        ))
                    })
                    .optional()?
                    .unwrap_or_else(|| "MISSING".into())
                } else {
                    "INVALID_REF".into()
                }
            }
            "business_object_records" => {
                if let Some((sp, obj)) = t.id.split_once('|') {
                    conn.query_row(
                        "SELECT count(*), coalesce(sum(revision), 0), coalesce(max(updated_at), 0)
                         FROM app_records
                         WHERE space_id=?1 AND collection=?2 AND deleted_at IS NULL",
                        params![sp, obj],
                        |r| {
                            Ok(format!(
                                "n{}:sr{}:u{}",
                                r.get::<_, i64>(0)?,
                                r.get::<_, i64>(1)?,
                                r.get::<_, i64>(2)?
                            ))
                        },
                    )?
                } else {
                    "INVALID_REF".into()
                }
            }
            other => format!("UNKNOWN:{other}"),
        };
        parts.push(format!("{}:{}:{}", t.kind, t.id, state));
    }

    let def_rev: i64 = conn
        .query_row(
            "SELECT current_revision FROM business_definitions WHERE definition_id=?1",
            [&spec.definition_id],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(0);
    parts.push(format!("def:{}:r{def_rev}", spec.definition_id));

    let auth_role: String = conn
        .query_row(
            "SELECT role FROM auth_user WHERE id=?1",
            [&spec.actor_user_id],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or_else(|| "MISSING".into());
    let (epoch_sum, active_bindings): (i64, i64) = conn.query_row(
        "SELECT coalesce(sum(grant_epoch), 0), count(*)
         FROM business_role_bindings
         WHERE subject_kind='user' AND subject_id=?1 AND revoked_at IS NULL",
        [&spec.actor_user_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    parts.push(format!(
        "grant:{}:{}:e{}:b{}",
        spec.actor_user_id, auth_role, epoch_sum, active_bindings
    ));

    Ok(sha256_hex(parts.join("|").as_bytes()))
}

// --- Anti-Salami Sliding 5-Minute Rate Buckets ---

fn salami_origin_class(principal: &PrincipalKind) -> &'static str {
    principal.as_label()
}

fn salami_window_start(now: i64) -> i64 {
    (now / SALAMI_WINDOW_MS) * SALAMI_WINDOW_MS
}

/// Checks whether executing one more R1 write against `target_key` would exceed the 5-minute
/// Anti-Salami threshold for this actor & principal class. Returns `true` when escalation to R2 is required.
pub fn should_escalate_salami(
    conn: &Connection,
    actor_id: &str,
    principal: &PrincipalKind,
    target_key: &str,
    now: i64,
) -> BusinessResult<bool> {
    let origin_class = salami_origin_class(principal);
    let cutoff = now - SALAMI_WINDOW_MS;
    let min_window = salami_window_start(cutoff);

    let mut stmt = conn.prepare_cached(
        "SELECT distinct_targets_json, write_count
         FROM salami_rate_buckets
         WHERE actor_id=?1 AND origin_class=?2 AND window_start>=?3",
    )?;
    let rows = stmt.query_map(params![actor_id, origin_class, min_window], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
    })?;

    let mut active_targets: BTreeMap<String, i64> = BTreeMap::new();
    let mut total_writes: usize = 0;
    for row in rows {
        let (json_str, writes) = row?;
        total_writes = total_writes.saturating_add(writes.max(0) as usize);
        if let Ok(map) = serde_json::from_str::<BTreeMap<String, i64>>(&json_str) {
            for (k, ts) in map {
                if ts >= cutoff {
                    let entry = active_targets.entry(k).or_insert(ts);
                    if ts > *entry {
                        *entry = ts;
                    }
                }
            }
        }
    }

    let is_new_target = !active_targets.contains_key(target_key);
    let projected_distinct = active_targets.len() + usize::from(is_new_target);
    let projected_writes = total_writes + 1;

    let (max_distinct, max_writes) = if principal.is_human_interactive() {
        (SALAMI_HUMAN_MAX_DISTINCT_TARGETS, 120)
    } else {
        (
            SALAMI_AGENT_MAX_DISTINCT_TARGETS,
            SALAMI_AGENT_MAX_TOTAL_WRITES,
        )
    };

    Ok(projected_distinct > max_distinct || projected_writes > max_writes)
}

pub fn record_salami_write(
    tx: &Transaction<'_>,
    actor_id: &str,
    principal: &PrincipalKind,
    target_key: &str,
    now: i64,
) -> BusinessResult<()> {
    let origin_class = salami_origin_class(principal);
    let window_start = salami_window_start(now);
    let cutoff = now - SALAMI_WINDOW_MS;

    let existing: Option<(i64, String)> = tx
        .prepare_cached(
            "SELECT write_count, distinct_targets_json
             FROM salami_rate_buckets
             WHERE actor_id=?1 AND origin_class=?2 AND window_start=?3",
        )?
        .query_row(params![actor_id, origin_class, window_start], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()?;

    let (prev_count, mut map) = match existing {
        Some((count, raw)) => (
            count,
            serde_json::from_str::<BTreeMap<String, i64>>(&raw).unwrap_or_default(),
        ),
        None => (0, BTreeMap::new()),
    };
    map.retain(|_, ts| *ts >= cutoff);
    map.insert(target_key.to_owned(), now);
    let map_json = serde_json::to_string(&map).unwrap_or_else(|_| "{}".into());

    tx.execute(
        "INSERT INTO salami_rate_buckets(actor_id, origin_class, window_start, write_count, distinct_targets_json, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(actor_id, origin_class, window_start)
         DO UPDATE SET write_count=excluded.write_count,
                       distinct_targets_json=excluded.distinct_targets_json,
                       updated_at=excluded.updated_at",
        params![actor_id, origin_class, window_start, prev_count + 1, map_json, now],
    )?;

    // Prune stale buckets older than 1 hour.
    tx.execute(
        "DELETE FROM salami_rate_buckets WHERE window_start < ?1",
        [now - 3_600_000],
    )?;
    Ok(())
}

// --- Approval Intent Creation ---

pub struct CreatedApprovalIntent {
    pub approval_id: String,
    pub plan_digest: String,
    pub base_state_hash: String,
    pub expires_at: i64,
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn create_approval_intent(
    tx: &Transaction<'_>,
    actor: &VerifiedActor,
    command_id: &str,
    risk_tier: &str,
    source: &str,
    idempotency_key: Option<&str>,
    input_hash: &str,
    canonical_plan: &Value,
    base_state_spec: &BaseStateSpec,
    preview: &Value,
    spoken_summary: &str,
    now: i64,
) -> BusinessResult<CreatedApprovalIntent> {
    let approval_id = format!("apr_{}", Uuid::new_v4().simple());
    let canonical_plan_json = canonical_json(canonical_plan);
    let plan_digest = sha256_hex(canonical_plan_json.as_bytes());
    let base_state_spec_json =
        serde_json::to_string(base_state_spec).map_err(|_| BusinessError::internal())?;
    let base_state_hash = compute_base_state_hash(tx, base_state_spec)?;
    let preview_json = serde_json::to_string(preview).unwrap_or_else(|_| "{}".into());
    let ttl_ms = if risk_tier == "R3" {
        R3_APPROVAL_TTL_MS
    } else {
        R2_APPROVAL_TTL_MS
    };
    let expires_at = now + ttl_ms;

    tx.execute(
        "INSERT INTO approval_intents(
            approval_id, instance_id, command_id, risk_tier,
            proposer_user_id, proposer_principal, approver_user_id,
            source, idempotency_key, input_hash, status,
            canonical_plan_json, plan_digest, base_state_spec_json, base_state_hash,
            preview_json, spoken_summary, server_nonce_hash,
            created_at, expires_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, ?8, ?9, 'pending', ?10, ?11, ?12, ?13, ?14, ?15, '', ?16, ?17)",
        params![
            approval_id,
            actor.instance_id,
            command_id,
            risk_tier,
            actor.user_id,
            actor.principal.as_label(),
            source,
            idempotency_key,
            input_hash,
            canonical_plan_json,
            plan_digest,
            base_state_spec_json,
            base_state_hash,
            preview_json,
            spoken_summary,
            now,
            expires_at,
        ],
    )?;

    Ok(CreatedApprovalIntent {
        approval_id,
        plan_digest,
        base_state_hash,
        expires_at,
    })
}

// --- HTTP Handlers: Agent Delegated Tokens (HumanInteractive ONLY) ---

pub(crate) async fn create_agent_token(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Json(req): Json<CreateAgentTokenRequest>,
) -> BusinessResult<Json<CreateAgentTokenResponse>> {
    spawn_blocking(move || {
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actor = verify_live_principal(&tx, &principal)?;
        actor.require_human_interactive()?;

        let label = req.label.trim();
        if label.is_empty() || label.len() > 120 {
            return Err(BusinessError::bad_request(
                "invalid_token_label",
                "令牌名称需在 1 到 120 个字符之间",
            ));
        }
        let max_risk_tier = req
            .max_risk_tier
            .as_deref()
            .unwrap_or("R2_PROPOSE")
            .trim()
            .to_owned();
        if !matches!(max_risk_tier.as_str(), "R0" | "R1" | "R2_PROPOSE") {
            return Err(BusinessError::bad_request(
                "invalid_max_risk_tier",
                "maxRiskTier 仅支持 R0、R1 或 R2_PROPOSE",
            ));
        }
        let ttl_secs = req.ttl_seconds.unwrap_or(DEFAULT_AGENT_TOKEN_TTL_SECS);
        if !(60..=MAX_AGENT_TOKEN_TTL_SECS).contains(&ttl_secs) {
            return Err(BusinessError::bad_request(
                "invalid_ttl",
                "令牌有效期需在 60 秒至 90 天之间",
            ));
        }

        let mut raw = [0u8; 32];
        getrandom::fill(&mut raw).map_err(|_| BusinessError::internal())?;
        let token = format!("vba_{}", URL_SAFE_NO_PAD.encode(raw));
        let token_prefix = token.chars().take(12).collect::<String>();
        let token_hash = sha256_hex(token.as_bytes());
        let token_id = format!("agt_{}", Uuid::new_v4().simple());
        let now = now_ms()?;
        let expires_at = now + ttl_secs * 1000;

        tx.execute(
            "INSERT INTO auth_agent_tokens(
                token_id, user_id, label, token_prefix, token_hash,
                max_risk_tier, created_by_session_id, created_at, expires_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                token_id,
                actor.user_id,
                label,
                token_prefix,
                token_hash,
                max_risk_tier,
                actor.session_id,
                now,
                expires_at,
            ],
        )?;

        write_audit_log(
            &tx,
            "auth.agent_token.create",
            "R2",
            &actor,
            "api",
            None,
            None,
            "agent_token",
            &token_id,
            &format!("签发 Agent 委托令牌 {label} ({max_risk_tier})"),
            &json!({ "tokenId": token_id, "label": label, "maxRiskTier": max_risk_tier }),
            "executed",
            now,
        )?;
        tx.commit()?;

        Ok(Json(CreateAgentTokenResponse {
            token_id,
            token,
            token_prefix,
            label: label.to_owned(),
            max_risk_tier,
            created_at: now,
            expires_at,
        }))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

pub(crate) async fn list_agent_tokens(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let conn = state.read_connection()?;
        let actor = verify_live_principal(&conn, &principal)?;
        actor.require_human_interactive()?;

        let mut stmt = conn.prepare_cached(
            "SELECT token_id, label, token_prefix, max_risk_tier, created_at, expires_at, revoked_at
             FROM auth_agent_tokens
             WHERE user_id=?1
             ORDER BY created_at DESC",
        )?;
        let tokens: Vec<AgentTokenRecord> = stmt
            .query_map([&actor.user_id], |r| {
                Ok(AgentTokenRecord {
                    token_id: r.get(0)?,
                    label: r.get(1)?,
                    token_prefix: r.get(2)?,
                    max_risk_tier: r.get(3)?,
                    created_at: r.get(4)?,
                    expires_at: r.get(5)?,
                    revoked_at: r.get(6)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Json(json!({ "tokens": tokens })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

pub(crate) async fn revoke_agent_token(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(token_id): Path<String>,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actor = verify_live_principal(&tx, &principal)?;
        actor.require_human_interactive()?;

        let now = now_ms()?;
        let updated = tx.execute(
            "UPDATE auth_agent_tokens SET revoked_at=?1
             WHERE token_id=?2 AND user_id=?3 AND revoked_at IS NULL",
            params![now, token_id, actor.user_id],
        )?;
        if updated == 0 {
            let exists: bool = tx
                .prepare_cached("SELECT 1 FROM auth_agent_tokens WHERE token_id=?1 AND user_id=?2")?
                .exists(params![token_id, actor.user_id])?;
            if !exists {
                return Err(BusinessError::not_found(
                    "agent_token_not_found",
                    "未找到对应的委托令牌",
                ));
            }
        }
        write_audit_log(
            &tx,
            "auth.agent_token.revoke",
            "R2",
            &actor,
            "api",
            None,
            None,
            "agent_token",
            &token_id,
            "撤销 Agent 委托令牌",
            &json!({ "tokenId": token_id }),
            "executed",
            now,
        )?;
        tx.commit()?;
        Ok(Json(
            json!({ "ok": true, "tokenId": token_id, "revokedAt": now }),
        ))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

// --- HTTP Handlers: P-256 Approval Keys (HumanInteractive ONLY) ---

pub(crate) async fn register_approval_key(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Json(req): Json<RegisterApprovalKeyRequest>,
) -> BusinessResult<Json<ApprovalKeyRecord>> {
    spawn_blocking(move || {
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actor = verify_live_principal(&tx, &principal)?;
        actor.require_human_interactive()?;

        let device_label = req.device_label.trim();
        if device_label.is_empty() || device_label.len() > 120 {
            return Err(BusinessError::bad_request(
                "invalid_device_label",
                "设备名称需在 1 到 120 个字符之间",
            ));
        }

        let (_vk, key_format, pem, sec1_hex, fingerprint) = parse_p256_public_key(&req.public_key)?;
        let key_id = format!("apk_{}", Uuid::new_v4().simple());
        let now = now_ms()?;

        tx.execute(
            "INSERT INTO auth_approval_keys(
                key_id, user_id, device_label, key_format,
                public_key_pem, public_key_sec1_hex, fingerprint_sha256, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                key_id,
                actor.user_id,
                device_label,
                key_format,
                pem,
                sec1_hex,
                fingerprint,
                now,
            ],
        )?;

        write_audit_log(
            &tx,
            "approvals.key.register",
            "R2",
            &actor,
            "api",
            None,
            None,
            "approval_key",
            &key_id,
            &format!("注册审批密钥 {device_label}"),
            &json!({ "keyId": key_id, "deviceLabel": device_label, "fingerprintSha256": fingerprint }),
            "executed",
            now,
        )?;
        tx.commit()?;

        Ok(Json(ApprovalKeyRecord {
            key_id,
            device_label: device_label.to_owned(),
            key_format: key_format.to_owned(),
            public_key_pem: pem,
            fingerprint_sha256: fingerprint,
            created_at: now,
            revoked_at: None,
        }))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

pub(crate) async fn list_approval_keys(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let conn = state.read_connection()?;
        let actor = verify_live_principal(&conn, &principal)?;
        actor.require_human_interactive()?;

        let mut stmt = conn.prepare_cached(
            "SELECT key_id, device_label, key_format, public_key_pem, fingerprint_sha256, created_at, revoked_at
             FROM auth_approval_keys
             WHERE user_id=?1
             ORDER BY created_at DESC",
        )?;
        let keys: Vec<ApprovalKeyRecord> = stmt
            .query_map([&actor.user_id], |r| {
                Ok(ApprovalKeyRecord {
                    key_id: r.get(0)?,
                    device_label: r.get(1)?,
                    key_format: r.get(2)?,
                    public_key_pem: r.get(3)?,
                    fingerprint_sha256: r.get(4)?,
                    created_at: r.get(5)?,
                    revoked_at: r.get(6)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Json(json!({ "keys": keys })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

pub(crate) async fn revoke_approval_key(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(key_id): Path<String>,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actor = verify_live_principal(&tx, &principal)?;
        actor.require_human_interactive()?;

        let now = now_ms()?;
        let updated = tx.execute(
            "UPDATE auth_approval_keys SET revoked_at=?1
             WHERE key_id=?2 AND user_id=?3 AND revoked_at IS NULL",
            params![now, key_id, actor.user_id],
        )?;
        if updated == 0 {
            let exists: bool = tx
                .prepare_cached("SELECT 1 FROM auth_approval_keys WHERE key_id=?1 AND user_id=?2")?
                .exists(params![key_id, actor.user_id])?;
            if !exists {
                return Err(BusinessError::not_found(
                    "approval_key_not_found",
                    "未找到对应的审批密钥",
                ));
            }
        }
        tx.commit()?;
        Ok(Json(
            json!({ "ok": true, "keyId": key_id, "revokedAt": now }),
        ))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

// --- HTTP Handlers: Approval Intent Listing, Reading, Cancelling, Challenge & Confirm ---

fn map_approval_view(row: &rusqlite::Row<'_>, now: i64) -> rusqlite::Result<ApprovalIntentView> {
    let raw_status: String = row.get(6)?;
    let expires_at: i64 = row.get(12)?;
    let effective_status = if raw_status == "pending" && expires_at <= now {
        "expired".to_owned()
    } else {
        raw_status
    };
    let preview_str: String = row.get(9)?;
    Ok(ApprovalIntentView {
        approval_id: row.get(0)?,
        command_id: row.get(1)?,
        risk_tier: row.get(2)?,
        proposer_user_id: row.get(3)?,
        proposer_principal: row.get(4)?,
        source: row.get(5)?,
        status: effective_status,
        plan_digest: row.get(7)?,
        base_state_hash: row.get(8)?,
        preview: json_field_or_empty_obj(&preview_str),
        spoken_summary: row.get(10)?,
        created_at: row.get(11)?,
        expires_at,
        consumed_at: row.get(13)?,
        consumed_by: row.get(14)?,
        cancelled_at: row.get(15)?,
        cancelled_by: row.get(16)?,
        receipt_id: row.get(17)?,
    })
}

pub(crate) async fn list_approvals(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    RawQuery(raw_query): RawQuery,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let conn = state.read_connection()?;
        let actor = verify_live_principal(&conn, &principal)?;
        let now = now_ms()?;
        let mut status_filter: Option<String> = None;
        let mut limit: i64 = 50;
        for (k, v) in form_urlencoded::parse(raw_query.as_deref().unwrap_or_default().as_bytes()) {
            match k.as_ref() {
                "status" if !v.trim().is_empty() => status_filter = Some(v.trim().to_owned()),
                "limit" => {
                    if let Ok(n) = v.parse::<i64>() {
                        limit = n;
                    }
                }
                _ => {}
            }
        }
        let limit = limit.clamp(1, 200);

        let mut approvals: Vec<ApprovalIntentView> = if actor.is_admin_or_manager() {
            let mut stmt = conn.prepare_cached(
                "SELECT approval_id, command_id, risk_tier, proposer_user_id, proposer_principal,
                        source, status, plan_digest, base_state_hash, preview_json, spoken_summary,
                        created_at, expires_at, consumed_at, consumed_by, cancelled_at, cancelled_by, receipt_id
                 FROM approval_intents
                 ORDER BY created_at DESC
                 LIMIT ?1",
            )?;
            stmt.query_map([limit], |r| map_approval_view(r, now))?
                .collect::<rusqlite::Result<_>>()?
        } else {
            let mut stmt = conn.prepare_cached(
                "SELECT approval_id, command_id, risk_tier, proposer_user_id, proposer_principal,
                        source, status, plan_digest, base_state_hash, preview_json, spoken_summary,
                        created_at, expires_at, consumed_at, consumed_by, cancelled_at, cancelled_by, receipt_id
                 FROM approval_intents
                 WHERE proposer_user_id=?1
                 ORDER BY created_at DESC
                 LIMIT ?2",
            )?;
            stmt.query_map(params![actor.user_id, limit], |r| map_approval_view(r, now))?
                .collect::<rusqlite::Result<_>>()?
        };

        if let Some(status_filter) = status_filter.as_deref() {
            approvals.retain(|item| item.status == status_filter);
        }

        Ok(Json(json!({ "approvals": approvals })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

pub(crate) async fn get_approval(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(approval_id): Path<String>,
) -> BusinessResult<Json<ApprovalIntentView>> {
    spawn_blocking(move || {
        let conn = state.read_connection()?;
        let actor = verify_live_principal(&conn, &principal)?;
        let now = now_ms()?;

        let view = conn
            .prepare_cached(
                "SELECT approval_id, command_id, risk_tier, proposer_user_id, proposer_principal,
                        source, status, plan_digest, base_state_hash, preview_json, spoken_summary,
                        created_at, expires_at, consumed_at, consumed_by, cancelled_at, cancelled_by, receipt_id
                 FROM approval_intents
                 WHERE approval_id=?1",
            )?
            .query_row([&approval_id], |r| map_approval_view(r, now))
            .optional()?
            .ok_or_else(|| BusinessError::not_found("approval_not_found", "未找到该审批单"))?;

        if view.proposer_user_id != actor.user_id && !actor.is_admin_or_manager() {
            return Err(BusinessError::forbidden(
                "forbidden_approval_actor",
                "无权查看他人的审批单",
            ));
        }

        Ok(Json(view))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

pub(crate) async fn cancel_approval(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(approval_id): Path<String>,
    body: Option<Json<CancelApprovalRequest>>,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actor = verify_live_principal(&tx, &principal)?;
        let now = now_ms()?;

        let row: Option<(String, String, String)> = tx
            .prepare_cached(
                "SELECT proposer_user_id, status, command_id FROM approval_intents WHERE approval_id=?1",
            )?
            .query_row([&approval_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .optional()?;
        let Some((proposer_user_id, status, command_id)) = row else {
            return Err(BusinessError::not_found("approval_not_found", "未找到该审批单"));
        };

        if proposer_user_id != actor.user_id && !actor.is_admin_or_manager() {
            return Err(BusinessError::forbidden(
                "forbidden_approval_actor",
                "仅发起人或管理员可取消该审批单",
            ));
        }
        if status == "consumed" {
            return Err(BusinessError::conflict(
                "approval_already_consumed",
                "该审批单已执行，无法取消",
            ));
        }

        let reason = body
            .and_then(|Json(b)| b.reason)
            .unwrap_or_default();
        if status == "pending" {
            tx.execute(
                "UPDATE approval_intents
                 SET status='cancelled', cancelled_at=?1, cancelled_by=?2
                 WHERE approval_id=?3 AND status='pending'",
                params![now, actor.user_id, approval_id],
            )?;
            write_audit_log(
                &tx,
                &format!("{command_id}.cancel_approval"),
                "R1",
                &actor,
                "api",
                Some(&approval_id),
                None,
                "approval",
                &approval_id,
                "取消待确认审批单",
                &json!({ "approvalId": approval_id, "reason": reason }),
                "cancelled",
                now,
            )?;
        }
        tx.commit()?;
        Ok(Json(json!({
            "ok": true,
            "approvalId": approval_id,
            "status": "cancelled",
            "cancelledAt": now,
        })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

/// `GET /api/approvals/{id}/challenge` — HARD 403 unless `PrincipalKind::HumanInteractive`!
/// Generates a one-time 256-bit `server_nonce` (persisting ONLY its SHA-256 hash) and returns
/// the server-computed canonical plan, planDigest, baseStateHash, expiresAt, and signing payload.
pub(crate) async fn get_approval_challenge(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(approval_id): Path<String>,
) -> BusinessResult<Json<ApprovalChallengeResponse>> {
    spawn_blocking(move || {
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actor = verify_live_principal(&tx, &principal)?;
        actor.require_human_interactive()?;

        let now = now_ms()?;
        let row = tx
            .prepare_cached(
                "SELECT instance_id, command_id, risk_tier, proposer_user_id, status,
                        canonical_plan_json, plan_digest, base_state_hash, preview_json,
                        spoken_summary, expires_at
                 FROM approval_intents
                 WHERE approval_id=?1",
            )?
            .query_row([&approval_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, String>(8)?,
                    r.get::<_, String>(9)?,
                    r.get::<_, i64>(10)?,
                ))
            })
            .optional()?
            .ok_or_else(|| BusinessError::not_found("approval_not_found", "未找到该审批单"))?;

        let (
            instance_id,
            command_id,
            risk_tier,
            proposer_user_id,
            status,
            canonical_plan_json,
            plan_digest,
            base_state_hash,
            preview_json,
            spoken_summary,
            expires_at,
        ) = row;

        if proposer_user_id != actor.user_id && !actor.is_admin_or_manager() {
            return Err(BusinessError::forbidden(
                "forbidden_approval_actor",
                "无权确认该审批单",
            ));
        }
        gateway::authorize_command_actor(&actor, &command_id)?;

        match status.as_str() {
            "consumed" => {
                return Err(BusinessError::conflict(
                    "approval_already_consumed",
                    "该审批单已被消费执行",
                ));
            }
            "cancelled" => {
                return Err(BusinessError::conflict(
                    "approval_cancelled",
                    "该审批单已取消",
                ));
            }
            "expired" => {
                return Err(BusinessError::gone("approval_expired", "该审批单已过期"));
            }
            _ => {}
        }
        if expires_at <= now {
            return Err(BusinessError::gone("approval_expired", "该审批单已过期"));
        }

        // Issue a fresh one-time 256-bit server nonce; store ONLY its SHA-256 hash.
        let mut nonce_raw = [0u8; 32];
        getrandom::fill(&mut nonce_raw).map_err(|_| BusinessError::internal())?;
        let server_nonce = hex::encode(nonce_raw);
        let server_nonce_hash = sha256_hex(server_nonce.as_bytes());

        let updated = tx.execute(
            "UPDATE approval_intents
             SET server_nonce_hash=?1, challenge_issued_at=?2
             WHERE approval_id=?3 AND status='pending' AND expires_at > ?2",
            params![server_nonce_hash, now, approval_id],
        )?;
        if updated != 1 {
            return Err(BusinessError::conflict(
                "approval_state_changed",
                "审批单状态已变化，请刷新后重试",
            ));
        }

        let registered_keys_count: i64 = tx.query_row(
            "SELECT count(*) FROM auth_approval_keys WHERE user_id=?1 AND revoked_at IS NULL",
            [&actor.user_id],
            |r| r.get(0),
        )?;
        let requires_signature = risk_tier == "R3" || registered_keys_count > 0;

        let challenge_message = approval_challenge_message(
            &instance_id,
            &approval_id,
            &actor.user_id,
            &plan_digest,
            &base_state_hash,
            &server_nonce,
        );
        let challenge_digest = sha256_hex(challenge_message.as_bytes());
        let canonical_plan = json_field_or_empty_obj(&canonical_plan_json);
        let preview = json_field_or_empty_obj(&preview_json);

        tx.commit()?;

        Ok(Json(ApprovalChallengeResponse {
            approval_id,
            instance_id,
            command_id,
            risk_tier,
            canonical_plan,
            plan_digest,
            base_state_hash,
            expires_at,
            server_nonce,
            challenge_message,
            challenge_digest,
            preview,
            spoken_summary,
            requires_signature,
            registered_keys_count: registered_keys_count.max(0) as usize,
        }))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

/// `POST /api/approvals/{id}/confirm` — HARD 403 unless `PrincipalKind::HumanInteractive`!
/// Runs all 5 CSCAP checks and executes the immutable `canonical_plan_json` inside a SINGLE
/// `BEGIN IMMEDIATE` transaction.
pub(crate) async fn confirm_approval(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    scheduler: Option<Extension<Arc<JobScheduler>>>,
    Path(approval_id): Path<String>,
    Json(req): Json<ConfirmApprovalRequest>,
) -> BusinessResult<Json<ConfirmApprovalResponse>> {
    let sched = scheduler.map(|Extension(s)| s);
    let response = spawn_blocking(move || {
        let mut conn = state.write_connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        // 1. Verify HumanInteractive principal + live auth_session + actor authorization.
        let actor = verify_live_principal(&tx, &principal)?;
        actor.require_human_interactive()?;
        let now = now_ms()?;

        let row = tx
            .prepare_cached(
                "SELECT instance_id, command_id, risk_tier, proposer_user_id, source,
                        idempotency_key, input_hash, status, canonical_plan_json, plan_digest,
                        base_state_spec_json, base_state_hash, server_nonce_hash, expires_at
                 FROM approval_intents
                 WHERE approval_id=?1",
            )?
            .query_row([&approval_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, String>(8)?,
                    r.get::<_, String>(9)?,
                    r.get::<_, String>(10)?,
                    r.get::<_, String>(11)?,
                    r.get::<_, String>(12)?,
                    r.get::<_, i64>(13)?,
                ))
            })
            .optional()?
            .ok_or_else(|| BusinessError::not_found("approval_not_found", "未找到该审批单"))?;

        let (
            instance_id,
            command_id,
            risk_tier,
            proposer_user_id,
            source,
            idempotency_key,
            input_hash,
            status,
            canonical_plan_json,
            plan_digest,
            base_state_spec_json,
            base_state_hash,
            server_nonce_hash,
            expires_at,
        ) = row;

        if instance_id != actor.instance_id {
            return Err(BusinessError::forbidden(
                "approval_instance_mismatch",
                "审批单不属于当前实例",
            ));
        }
        if proposer_user_id != actor.user_id && !actor.is_admin_or_manager() {
            return Err(BusinessError::forbidden(
                "forbidden_approval_actor",
                "无权确认该审批单",
            ));
        }
        gateway::authorize_command_actor(&actor, &command_id)?;

        match status.as_str() {
            "consumed" => {
                return Err(BusinessError::conflict(
                    "approval_already_consumed",
                    "该审批单已被执行，禁止重放",
                ));
            }
            "cancelled" => {
                return Err(BusinessError::conflict(
                    "approval_cancelled",
                    "该审批单已取消",
                ));
            }
            "expired" => {
                return Err(BusinessError::gone("approval_expired", "该审批单已过期"));
            }
            _ => {}
        }
        if expires_at <= now {
            return Err(BusinessError::gone("approval_expired", "该审批单已过期"));
        }

        // Verify immutable canonical plan integrity against stored plan_digest.
        let recomputed_plan_digest = sha256_hex(canonical_plan_json.as_bytes());
        if !bool::from(
            recomputed_plan_digest
                .as_bytes()
                .ct_eq(plan_digest.as_bytes()),
        ) {
            return Err(BusinessError::forbidden(
                "approval_plan_tampered",
                "审批计划摘要校验失败",
            ));
        }
        if let Some(client_digest) = req.plan_digest.as_deref()
            && !bool::from(client_digest.as_bytes().ct_eq(plan_digest.as_bytes()))
        {
            return Err(BusinessError::forbidden(
                "approval_digest_mismatch",
                "提交的计划摘要与服务端固化计划不一致",
            ));
        }
        if let Some(client_state_hash) = req.base_state_hash.as_deref()
            && !bool::from(
                client_state_hash
                    .as_bytes()
                    .ct_eq(base_state_hash.as_bytes()),
            )
        {
            return Err(BusinessError::conflict(
                "stale_approval_state",
                "提交的状态基线与服务端不一致",
            ));
        }

        // 2. Verify one-time serverNonce & ECDSA P-256 signature.
        if server_nonce_hash.is_empty() || req.server_nonce.trim().is_empty() {
            return Err(BusinessError::forbidden(
                "challenge_required",
                "确认前必须先通过真人会话获取审批挑战",
            ));
        }
        let presented_nonce_hash = sha256_hex(req.server_nonce.trim().as_bytes());
        if !bool::from(
            presented_nonce_hash
                .as_bytes()
                .ct_eq(server_nonce_hash.as_bytes()),
        ) {
            return Err(BusinessError::forbidden(
                "invalid_approval_nonce",
                "审批挑战随机数校验失败",
            ));
        }

        let challenge_message = approval_challenge_message(
            &instance_id,
            &approval_id,
            &actor.user_id,
            &plan_digest,
            &base_state_hash,
            req.server_nonce.trim(),
        );

        let active_keys: Vec<(String, String)> = {
            let mut stmt = tx.prepare_cached(
                "SELECT key_id, public_key_sec1_hex
                 FROM auth_approval_keys
                 WHERE user_id=?1 AND revoked_at IS NULL",
            )?;
            stmt.query_map([&actor.user_id], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<rusqlite::Result<_>>()?
        };

        let must_verify_p256 = risk_tier == "R3"
            || !active_keys.is_empty()
            || req.signature.is_some()
            || req.key_id.is_some();

        if must_verify_p256 {
            if active_keys.is_empty() {
                return Err(BusinessError::forbidden(
                    "approval_key_required",
                    "请先登记 P-256 审批密钥后再执行该高风险操作",
                ));
            }
            let sig_raw = req.signature.as_deref().ok_or_else(|| {
                BusinessError::forbidden(
                    "approval_signature_required",
                    "缺少必需的 ECDSA P-256 审批签名",
                )
            })?;
            let sig = parse_p256_signature(sig_raw)?;

            let verified = if let Some(requested_key_id) = req.key_id.as_deref() {
                let (_, sec1_hex) = active_keys
                    .iter()
                    .find(|(kid, _)| kid == requested_key_id)
                    .ok_or_else(|| {
                        BusinessError::forbidden(
                            "approval_key_not_found",
                            "指定的审批密钥不存在或已撤销",
                        )
                    })?;
                let bytes = hex::decode(sec1_hex).map_err(|_| BusinessError::internal())?;
                let vk =
                    VerifyingKey::from_sec1_bytes(&bytes).map_err(|_| BusinessError::internal())?;
                verify_p256_signature(&vk, &challenge_message, &sig)
            } else {
                active_keys.iter().any(|(_, sec1_hex)| {
                    hex::decode(sec1_hex)
                        .ok()
                        .and_then(|b| VerifyingKey::from_sec1_bytes(&b).ok())
                        .is_some_and(|vk| verify_p256_signature(&vk, &challenge_message, &sig))
                })
            };

            if !verified {
                return Err(BusinessError::forbidden(
                    "invalid_approval_signature",
                    "ECDSA P-256 审批签名验证失败",
                ));
            }
        } else if let Some(mode) = req.confirmation_mode.as_deref()
            && mode != "portal"
        {
            return Err(BusinessError::bad_request(
                "invalid_confirmation_mode",
                "未登记密钥时仅支持受信任 Web Portal 确认模式",
            ));
        }

        // 3. Atomically consume the approval intent (prevents replay & double execution).
        let consumed = tx.execute(
            "UPDATE approval_intents
             SET status='consumed', consumed_at=?1, consumed_by=?2
             WHERE approval_id=?3
               AND status='pending'
               AND expires_at > ?1
               AND server_nonce_hash=?4",
            params![now, actor.user_id, approval_id, server_nonce_hash],
        )?;
        if consumed != 1 {
            return Err(BusinessError::conflict(
                "approval_already_consumed",
                "审批单已过期、被消费或挑战已更新",
            ));
        }

        // 4. Recompute live base_state_hash inside the SAME transaction; abort with 409 on drift!
        let base_spec: BaseStateSpec =
            serde_json::from_str(&base_state_spec_json).map_err(|_| BusinessError::internal())?;
        let live_state_hash = compute_base_state_hash(&tx, &base_spec)?;
        if !bool::from(live_state_hash.as_bytes().ct_eq(base_state_hash.as_bytes())) {
            return Err(BusinessError::conflict(
                "stale_approval_state",
                "目标记录、业务定义或权限在预览后已发生变化，请重新预览后再确认",
            )
            .with_details(json!({
                "expectedBaseStateHash": base_state_hash,
                "liveBaseStateHash": live_state_hash,
            })));
        }

        // 5. Execute the immutable stored canonical plan and write receipt + audit log atomically.
        let canonical_plan: Value =
            serde_json::from_str(&canonical_plan_json).map_err(|_| BusinessError::internal())?;
        let exec = gateway::execute_canonical_plan(&tx, &actor, &command_id, &canonical_plan, now)?;

        let receipt_id = format!("rcpt_{}", Uuid::new_v4().simple());
        let effective_idem = idempotency_key.unwrap_or_else(|| format!("approval:{approval_id}"));
        let receipt_payload_hash = if input_hash.is_empty() {
            plan_digest.as_str()
        } else {
            input_hash.as_str()
        };
        let result_json = serde_json::to_string(&exec.data).unwrap_or_else(|_| "{}".into());

        tx.execute(
            "INSERT OR REPLACE INTO command_receipts(
                receipt_id, actor_user_id, command_id, idempotency_key,
                payload_hash, approval_id, status, result_json, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'executed', ?7, ?8)",
            params![
                receipt_id,
                proposer_user_id,
                command_id,
                effective_idem,
                receipt_payload_hash,
                approval_id,
                result_json,
                now,
            ],
        )?;

        tx.execute(
            "UPDATE approval_intents SET receipt_id=?1 WHERE approval_id=?2",
            params![receipt_id, approval_id],
        )?;

        let audit_id = write_audit_log(
            &tx,
            &command_id,
            &risk_tier,
            &actor,
            &source,
            Some(&approval_id),
            Some(&receipt_id),
            &exec.target_kind,
            &exec.target_id,
            &exec.summary,
            &exec.diff,
            "executed",
            now,
        )?;

        tx.commit()?;

        Ok(Json(ConfirmApprovalResponse {
            status: "executed".into(),
            approval_id,
            command_id,
            receipt_id,
            audit_id,
            data: exec.data,
        }))
    })
    .await
    .map_err(|_| BusinessError::internal())??;
    if let Some(s) = sched {
        s.notify();
    }
    Ok(response)
}
