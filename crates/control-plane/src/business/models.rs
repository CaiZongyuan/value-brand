use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum RiskTier {
    R0,
    R1,
    R2,
    R3,
}

impl RiskTier {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::R0 => "R0",
            Self::R1 => "R1",
            Self::R2 => "R2",
            Self::R3 => "R3",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandDescriptor {
    pub command_id: String,
    pub title: String,
    pub description: String,
    pub risk_tier: RiskTier,
    pub idempotent: bool,
    pub parameters_schema: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandPreviewRequest {
    #[serde(default)]
    pub input: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandPreviewResponse {
    pub command_id: String,
    pub risk_tier: RiskTier,
    pub effective_risk_tier: RiskTier,
    pub needs_confirmation: bool,
    pub affected_count: usize,
    pub before: Value,
    pub after: Value,
    pub diff: Value,
    pub warnings: Vec<String>,
    pub collisions: Vec<Value>,
    pub base_state_hash: String,
    pub spoken_summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandExecuteRequest {
    #[serde(default)]
    pub input: Value,
    pub expected_revision: Option<i64>,
    pub idempotency_key: Option<String>,
    pub source: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandExecuteResponse {
    pub status: String,
    pub command_id: String,
    pub risk_tier: RiskTier,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receipt_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audit_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replayed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    // Present when status == "needs_confirmation"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_state_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spoken_summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub escalated_by_salami: Option<bool>,
}

// --- Core Business Entities ---

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamRecord {
    pub team_id: String,
    pub name: String,
    pub description: String,
    pub status: String,
    pub revision: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmployeeRecord {
    pub employee_id: String,
    pub account_id: Option<String>,
    pub name: String,
    pub role: String,
    pub team_id: Option<String>,
    pub phone: String,
    pub email: String,
    pub status: String,
    pub custom: Value,
    pub revision: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberRecord {
    pub member_id: String,
    pub account_id: Option<String>,
    pub name: String,
    pub phone: String,
    pub email: String,
    pub tier: String,
    pub status: String,
    pub owner_employee_id: Option<String>,
    pub expires_on: Option<String>,
    pub notes: String,
    pub custom: Value,
    pub revision: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceRecord {
    pub service_id: String,
    pub name: String,
    pub name_en: String,
    pub module_key: String,
    pub description: String,
    pub unit_minutes: i64,
    pub default_capacity: i64,
    pub price_cents: i64,
    pub status: String,
    pub universal_id: Option<String>,
    pub origin: String,
    pub custom: Value,
    pub revision: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppointmentRecord {
    pub appointment_id: String,
    pub service_id: String,
    pub member_id: String,
    pub coach_employee_id: String,
    pub start_at: i64,
    pub end_at: i64,
    pub capacity: i64,
    pub seats_booked: i64,
    pub status: String,
    pub notes: String,
    pub cancel_reason: Option<String>,
    pub revision: i64,
    pub created_by: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRecord {
    pub task_id: String,
    pub title: String,
    pub description: String,
    pub status: String,
    pub priority: String,
    pub assignee_employee_id: Option<String>,
    pub member_id: Option<String>,
    pub due_at: Option<i64>,
    pub completed_at: Option<i64>,
    pub completed_by: Option<String>,
    pub revision: i64,
    pub created_by: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditLogRecord {
    pub audit_id: String,
    pub command_id: String,
    pub risk_tier: String,
    pub actor_user_id: String,
    pub principal_kind: String,
    pub source: String,
    pub approval_id: Option<String>,
    pub receipt_id: Option<String>,
    pub target_kind: String,
    pub target_id: String,
    pub summary: String,
    pub diff: Value,
    pub status: String,
    pub created_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateInstallRecord {
    pub install_id: String,
    pub template_id: String,
    pub template_version: String,
    pub definition_revision: i64,
    pub installed_by: String,
    pub installed_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BusinessCounts {
    pub teams: i64,
    pub employees: i64,
    pub members: i64,
    pub services: i64,
    pub appointments: i64,
    pub tasks: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BusinessDescribeResult {
    pub instance_id: String,
    pub definition_revision: i64,
    pub definition: Value,
    pub installs: Vec<TemplateInstallRecord>,
    pub counts: BusinessCounts,
    pub catalog_count: usize,
}

// --- CSCAP State Binding & API Models ---

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct StateTargetRef {
    pub kind: String,
    pub id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseStateSpec {
    pub targets: Vec<StateTargetRef>,
    pub definition_id: String,
    pub actor_user_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateAgentTokenRequest {
    pub label: String,
    pub max_risk_tier: Option<String>,
    pub ttl_seconds: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateAgentTokenResponse {
    pub token_id: String,
    pub token: String,
    pub token_prefix: String,
    pub label: String,
    pub max_risk_tier: String,
    pub created_at: i64,
    pub expires_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTokenRecord {
    pub token_id: String,
    pub label: String,
    pub token_prefix: String,
    pub max_risk_tier: String,
    pub created_at: i64,
    pub expires_at: i64,
    pub revoked_at: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterApprovalKeyRequest {
    pub device_label: String,
    pub public_key: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalKeyRecord {
    pub key_id: String,
    pub device_label: String,
    pub key_format: String,
    pub public_key_pem: String,
    pub fingerprint_sha256: String,
    pub created_at: i64,
    pub revoked_at: Option<i64>,
}

/// Public view of an approval intent returned by GET /api/approvals and GET /api/approvals/{id}.
/// Structurally omits `server_nonce` and `server_nonce_hash` so agents can NEVER read them.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalIntentView {
    pub approval_id: String,
    pub command_id: String,
    pub risk_tier: String,
    pub proposer_user_id: String,
    pub proposer_principal: String,
    pub source: String,
    pub status: String,
    pub plan_digest: String,
    pub base_state_hash: String,
    pub preview: Value,
    pub spoken_summary: String,
    pub created_at: i64,
    pub expires_at: i64,
    pub consumed_at: Option<i64>,
    pub consumed_by: Option<String>,
    pub cancelled_at: Option<i64>,
    pub cancelled_by: Option<String>,
    pub receipt_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalChallengeResponse {
    pub approval_id: String,
    pub instance_id: String,
    pub command_id: String,
    pub risk_tier: String,
    pub canonical_plan: Value,
    pub plan_digest: String,
    pub base_state_hash: String,
    pub expires_at: i64,
    pub server_nonce: String,
    pub challenge_message: String,
    pub challenge_digest: String,
    pub preview: Value,
    pub spoken_summary: String,
    pub requires_signature: bool,
    pub registered_keys_count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmApprovalRequest {
    pub server_nonce: String,
    pub signature: Option<String>,
    pub key_id: Option<String>,
    pub plan_digest: Option<String>,
    pub base_state_hash: Option<String>,
    pub confirmation_mode: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmApprovalResponse {
    pub status: String,
    pub approval_id: String,
    pub command_id: String,
    pub receipt_id: String,
    pub audit_id: String,
    pub data: Value,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelApprovalRequest {
    pub reason: Option<String>,
}
