//! Deterministic, Zero-LLM, Relative-Dated Vivian Club Golden Scenario Packs.
//! Inspired by ClinMesh's authored case packs + density stress mode:
//! loads realistic Chinese operational state across all 10 Business Console tabs in a single
//! `BEGIN IMMEDIATE` transaction while strictly preserving `auth_user`, `auth_session`,
//! `auth_approval_keys`, and `auth_agent_tokens`.
use axum::{
    Json,
    extract::{Path, State},
};
use chrono::{DateTime, Duration as ChronoDuration, FixedOffset, TimeZone, Utc};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::task::spawn_blocking;

use super::{
    BusinessError, BusinessResult, RequestPrincipal, VerifiedActor, gateway, now_ms, sha256_hex,
    template::{self, TemplateKind},
    verify_live_principal, write_audit_log,
};
use crate::{
    PrincipalKind, Snapshot,
    business_definition::{projections, schema::BUSINESS_WORKSPACE_SPACE_ID},
    knowledge::{
        chunker::{DEFAULT_MAX_CHUNK_CHARS, chunk_text},
        search::index_document_version,
    },
};

const SCENARIO_APPROVAL_TTL_MS: i64 = 30 * 60 * 1_000;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioEntityCounts {
    pub teams: i64,
    pub employees: i64,
    pub members: i64,
    pub services: i64,
    pub appointments: i64,
    pub tasks: i64,
    pub knowledge_docs: i64,
    pub analytics_artifacts: i64,
    pub pending_approvals: i64,
    pub intake_records: i64,
    pub rules: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StarterPrompt {
    pub id: String,
    pub label: String,
    pub label_en: String,
    pub prompt: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioPackSummary {
    pub pack_id: String,
    pub title: String,
    pub title_en: String,
    pub badge: String,
    pub badge_en: String,
    pub summary: String,
    pub summary_en: String,
    pub highlights: Vec<String>,
    pub estimated_counts: ScenarioEntityCounts,
    pub starter_prompts: Vec<StarterPrompt>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetScenarioRequest {
    #[serde(default)]
    pub mode: Option<String>,
}

// ============================================================================
// Relative Date Helpers (Asia/Shanghai UTC+8)
// ============================================================================

fn shanghai_offset() -> FixedOffset {
    FixedOffset::east_opt(8 * 3600).expect("UTC+8 offset is always valid")
}

pub(crate) fn iso_date_offset(now: i64, day_offset: i64) -> String {
    let dt = DateTime::from_timestamp_millis(now)
        .unwrap_or_else(Utc::now)
        .with_timezone(&shanghai_offset());
    let target = dt.date_naive() + ChronoDuration::days(day_offset);
    target.format("%Y-%m-%d").to_string()
}

pub(crate) fn day_hour_ms(now: i64, day_offset: i64, hour: u32, minute: u32) -> i64 {
    let tz = shanghai_offset();
    let dt = DateTime::from_timestamp_millis(now)
        .unwrap_or_else(Utc::now)
        .with_timezone(&tz);
    let target_date = dt.date_naive() + ChronoDuration::days(day_offset);
    let naive = target_date
        .and_hms_opt(hour.min(23), minute.min(59), 0)
        .expect("valid time");
    tz.from_local_datetime(&naive)
        .single()
        .map(|d| d.timestamp_millis())
        .unwrap_or(now)
}

pub(crate) fn shanghai_day_bounds(now: i64, day_offset: i64) -> (i64, i64) {
    let start = day_hour_ms(now, day_offset, 0, 0);
    let end = start + 86_400_000;
    (start, end)
}

// ============================================================================
// Catalog Metadata for All 5 Vivian Club Golden Scenario Packs
// ============================================================================

pub fn scenario_catalog() -> Vec<ScenarioPackSummary> {
    vec![
        ScenarioPackSummary {
            pack_id: "vivian_flagship_day".into(),
            title: "Vivian 旗舰店 · 完整运营日".into(),
            title_en: "Vivian Flagship · Full Ops Day".into(),
            badge: "旗舰推荐".into(),
            badge_en: "Featured".into(),
            summary: "覆盖 6 大部门、10 位员工、28 位各等级会员、今日满班普拉提排课、7 篇 FTS5 知识库 SOP、3 份经营分析报表与 2 条可执行 CSCAP 审批单的端到端完整场景。".into(),
            summary_en: "End-to-end flagship day with 6 departments, 10 staff, 28 tiered members, a 4/4 full Pilates slot, 7 FTS5 KB documents, 3 analytics artifacts, and 2 live CSCAP approvals.".into(),
            highlights: vec![
                "6 部门 × 6 服务（含春季精油芳疗沙龙 ¥499）× 10 员工".into(),
                "28 会员（4 黑卡 / 8 VIP / 10 金卡 / 6 银卡，含 5 位 14 天内到期续费名单）".into(),
                "24 预约（含今日 4/4 满课普拉提）+ 16 任务 + 10 份动态建档问卷".into(),
                "7 篇完整中文 Markdown 知识库（覆盖公开 / 员工 / 馆主私密 / 草稿）+ 2 条真实 CSCAP 待审批单".into(),
            ],
            estimated_counts: ScenarioEntityCounts {
                teams: 6,
                employees: 10,
                members: 28,
                services: 6,
                appointments: 24,
                tasks: 16,
                knowledge_docs: 7,
                analytics_artifacts: 3,
                pending_approvals: 2,
                intake_records: 10,
                rules: 2,
            },
            starter_prompts: vec![
                StarterPrompt {
                    id: "flagship_brief".into(),
                    label: "今日经营简报".into(),
                    label_en: "Today's Ops Brief".into(),
                    prompt: "请给我生成今天 Vivian 旗舰店的经营简报，包含会员分布、今日排课与待审批事项。".into(),
                },
                StarterPrompt {
                    id: "flagship_renewal_assign".into(),
                    label: "到期 VIP 批量分派审批".into(),
                    label_en: "Propose VIP Renewal Batch Assign".into(),
                    prompt: "把 14 天内即将到期的 VIP 会员批量分配给林婉清跟进续费，发起 CSCAP 审批。".into(),
                },
                StarterPrompt {
                    id: "flagship_skincare_sop".into(),
                    label: "敏感肌过敏应急 SOP".into(),
                    label_en: "Sensitive Skin Emergency SOP".into(),
                    prompt: "检索知识库：会员护理中出现敏感肌泛红过敏时，应该按什么 SOP 应急处理？".into(),
                },
                StarterPrompt {
                    id: "flagship_revenue_sql".into(),
                    label: "项目营收 SQL 柱状图".into(),
                    label_en: "Service Revenue SQL Chart".into(),
                    prompt: "用 SQL 分析各服务项目的预约量与营收排名，生成柱状图分析方案。".into(),
                },
                StarterPrompt {
                    id: "flagship_create_task".into(),
                    label: "一键新建黑卡回访任务".into(),
                    label_en: "Create Black-Card Follow-Up Task".into(),
                    prompt: "创建一个高优先级跟进任务：致电黑卡会员沈知微确认春季香氛沙龙出席时段。".into(),
                },
            ],
        },
        ScenarioPackSummary {
            pack_id: "vivian_renewal_sprint".into(),
            title: "季度续费冲刺 & 审批演练".into(),
            title_en: "Quarterly Renewal Sprint & CSCAP Drill".into(),
            badge: "审批演练".into(),
            badge_en: "CSCAP Drill".into(),
            summary: "聚焦季度续费高压期：10 位 3–10 天内到期会员集中压在单一顾问名下，内置 3 条不同类型的真实待审批 CSCAP 单（批量分配 / 归档会员 / 启用自动化规则）。".into(),
            summary_en: "High-urgency renewal window with 10 expiring members overloaded on one advisor and 3 live CSCAP approvals (batch assign, archive member, enable rule).".into(),
            highlights: vec![
                "10/16 会员将在 3–10 天内到期，顾问苏晴负载过高急需重分配".into(),
                "3 条真实 CSCAP 审批单：member.batch_assign / member.archive / rule.enable".into(),
                "4 篇续费话术、权益阶梯、退费红线与过敏禁忌知识文档".into(),
            ],
            estimated_counts: ScenarioEntityCounts {
                teams: 6,
                employees: 6,
                members: 16,
                services: 5,
                appointments: 10,
                tasks: 10,
                knowledge_docs: 4,
                analytics_artifacts: 2,
                pending_approvals: 3,
                intake_records: 4,
                rules: 2,
            },
            starter_prompts: vec![
                StarterPrompt {
                    id: "ren_approvals".into(),
                    label: "盘点待确认 CSCAP 审批".into(),
                    label_en: "Review Pending Approvals".into(),
                    prompt: "列出当前全部待确认的 CSCAP 审批单并说明各自的风险等级与影响范围。".into(),
                },
                StarterPrompt {
                    id: "ren_expiring".into(),
                    label: "排查 10 天内到期会员".into(),
                    label_en: "List Expiring Members".into(),
                    prompt: "筛选未来 10 天内到期的 VIP 与金卡会员，按到期日给出续费优先级。".into(),
                },
                StarterPrompt {
                    id: "ren_refund_policy".into(),
                    label: "退费红线与转卡规范".into(),
                    label_en: "Refund & Transfer Policy".into(),
                    prompt: "查询知识库里的会籍退费审批红线与转卡手续费规范。".into(),
                },
                StarterPrompt {
                    id: "ren_rebalance".into(),
                    label: "批量重分配续费名单".into(),
                    label_en: "Rebalance Overloaded Advisor".into(),
                    prompt: "将即将到期的会员批量分派给林婉清协助冲刺续费。".into(),
                },
            ],
        },
        ScenarioPackSummary {
            pack_id: "vivian_pilates_peak".into(),
            title: "周末普拉提满课排班 & 冲突调度".into(),
            title_en: "Weekend Pilates Peak & Conflict Scheduling".into(),
            badge: "排班冲突".into(),
            badge_en: "Peak Schedule".into(),
            summary: "模拟周末普拉提高峰日：4 位普拉提教练、32 场紧凑排课（含多节 4/4 满员团课与私教连堂），用于演练席位上限、时间冲突检测与候补调度。".into(),
            summary_en: "Weekend Pilates surge with 4 coaches and 32 tightly packed sessions including 4/4 full group slots to test capacity & conflict detection.".into(),
            highlights: vec![
                "8 员工（4 名普拉提教练 + 4 名运营顾问）× 24 会员 × 32 场紧凑排课".into(),
                "今明两天多节 4/4 满员核心器械团课，直观验证席位容量与教练时间重叠".into(),
                "5 篇排班候补、产后核心评估与器械维护知识库 + 1 条待批取消预约单".into(),
            ],
            estimated_counts: ScenarioEntityCounts {
                teams: 6,
                employees: 8,
                members: 24,
                services: 5,
                appointments: 32,
                tasks: 10,
                knowledge_docs: 5,
                analytics_artifacts: 2,
                pending_approvals: 1,
                intake_records: 6,
                rules: 1,
            },
            starter_prompts: vec![
                StarterPrompt {
                    id: "pil_schedule".into(),
                    label: "核查今日满课与教练排班".into(),
                    label_en: "Inspect Full Classes & Coach Load".into(),
                    prompt: "查看今明两天的普拉提排课与满课情况，找出最繁忙的教练。".into(),
                },
                StarterPrompt {
                    id: "pil_load_sql".into(),
                    label: "教练排课负载 SQL 表".into(),
                    label_en: "Coach Schedule Load SQL".into(),
                    prompt: "用 SQL 统计每位教练当前的已排课节数与总预约席位。".into(),
                },
                StarterPrompt {
                    id: "pil_waitlist_sop".into(),
                    label: "团课候补与爽约规则".into(),
                    label_en: "Waitlist & No-Show Policy".into(),
                    prompt: "检索知识库：普拉提团课满员后的候补递补与 12 小时内改约规则是什么？".into(),
                },
                StarterPrompt {
                    id: "pil_task".into(),
                    label: "新建候补通知任务".into(),
                    label_en: "Create Waitlist Notification Task".into(),
                    prompt: "创建一个紧急跟进任务：通知周末 10:00 普拉提候补名单确认加场意愿。".into(),
                },
            ],
        },
        ScenarioPackSummary {
            pack_id: "vivian_analytics_density".into(),
            title: "经营分析 · 高密度压测包".into(),
            title_en: "Analytics · High-Density Benchmark Pack".into(),
            badge: "压测数据".into(),
            badge_en: "Stress Pack".into(),
            summary: "面向虚拟滚动列表、DuckDB-Wasm Arrow IPC 本地分析与 FTS5 检索的高密度数据集：300 会员 × 640 预约 × 120 任务 × 80 建档问卷 × 10 篇知识库 × 4 份分析报表。".into(),
            summary_en: "High-density benchmark pack with 300 members across 12 cohorts, 640 appointments, 120 tasks, 80 dynamic intakes, 10 KB docs, and 4 analytics reports.".into(),
            highlights: vec![
                "20 员工 × 300 会员（覆盖 4 等级与 12 个月入籍队列）".into(),
                "640 预约（横跨过去 90 天与未来 14 天）+ 120 任务 + 80 份动态建档记录".into(),
                "10 篇全链路知识库 + 4 份已保存分析报表 + 2 条待确认 CSCAP 审批".into(),
            ],
            estimated_counts: ScenarioEntityCounts {
                teams: 6,
                employees: 20,
                members: 300,
                services: 6,
                appointments: 640,
                tasks: 120,
                knowledge_docs: 10,
                analytics_artifacts: 4,
                pending_approvals: 2,
                intake_records: 80,
                rules: 2,
            },
            starter_prompts: vec![
                StarterPrompt {
                    id: "den_tier_pie".into(),
                    label: "300 会员等级占比饼图".into(),
                    label_en: "300-Member Tier Distribution".into(),
                    prompt: "统计 300 名会员的各等级分布，生成饼图 SQL 分析。".into(),
                },
                StarterPrompt {
                    id: "den_revenue_bar".into(),
                    label: "90 天项目营收柱状图".into(),
                    label_en: "90-Day Service Revenue Bar".into(),
                    prompt: "按服务项目汇总近 90 天预约营收与人次，输出柱状图 SQL。".into(),
                },
                StarterPrompt {
                    id: "den_overview".into(),
                    label: "全量经营体量概览".into(),
                    label_en: "Full Scale KPI Brief".into(),
                    prompt: "汇总当前高密度压测环境的全部经营指标、待办任务与待审批事项。".into(),
                },
                StarterPrompt {
                    id: "den_coach_table".into(),
                    label: "20 位员工排班负载表".into(),
                    label_en: "20-Staff Schedule Load Table".into(),
                    prompt: "用 SQL 查看所有在职教练与顾问的排课负载排行榜。".into(),
                },
            ],
        },
        ScenarioPackSummary {
            pack_id: "vivian_clean_template".into(),
            title: "纯净 Vivian 模板".into(),
            title_en: "Clean Vivian Template".into(),
            badge: "零示例会员".into(),
            badge_en: "Zero Demo Data".into(),
            summary: "严格遵循零虚假会员原则的纯净 Vivian Club 初始化环境：仅保留 6 部门、5 核心服务项目与会员建档定义，便于从零录入真实数据。".into(),
            summary_en: "Pure Vivian Club template with 6 teams, 5 core services, and member intake definitions — zero fake members, employees, or demo bookings.".into(),
            highlights: vec![
                "6 个标准 Vivian 部门 + 5 项标准核心服务".into(),
                "0 虚假会员、0 示例员工、0 演示预约、0 演示文档".into(),
                "完整保留当前登录账号、P-256 审批密钥与 Agent 委托令牌".into(),
            ],
            estimated_counts: ScenarioEntityCounts {
                teams: 6,
                employees: 0,
                members: 0,
                services: 5,
                appointments: 0,
                tasks: 0,
                knowledge_docs: 0,
                analytics_artifacts: 0,
                pending_approvals: 0,
                intake_records: 0,
                rules: 0,
            },
            starter_prompts: vec![
                StarterPrompt {
                    id: "clean_overview".into(),
                    label: "检查纯净模板状态".into(),
                    label_en: "Verify Clean Template".into(),
                    prompt: "查看当前纯净 Vivian 模板已安装的服务项目与工作区计数。".into(),
                },
                StarterPrompt {
                    id: "clean_first_task".into(),
                    label: "新建开业准备任务".into(),
                    label_en: "Create Opening Checklist Task".into(),
                    prompt: "创建一个高优先级任务：录入首批门店教练档案并导入真实会员通讯录。".into(),
                },
            ],
        },
    ]
}

pub(crate) fn compute_live_counts(
    conn: &Connection,
    now: i64,
) -> BusinessResult<ScenarioEntityCounts> {
    let q = |sql: &str| -> BusinessResult<i64> { Ok(conn.query_row(sql, [], |r| r.get(0))?) };
    let pending_approvals: i64 = conn.query_row(
        "SELECT count(*) FROM approval_intents WHERE status='pending' AND expires_at > ?1",
        [now],
        |r| r.get(0),
    )?;
    let intake_records: i64 = conn.query_row(
        "SELECT count(*) FROM app_records
         WHERE space_id=?1 AND collection='member_intake' AND deleted_at IS NULL",
        [BUSINESS_WORKSPACE_SPACE_ID],
        |r| r.get(0),
    )?;
    Ok(ScenarioEntityCounts {
        teams: q("SELECT count(*) FROM business_teams")?,
        employees: q("SELECT count(*) FROM business_employees")?,
        members: q("SELECT count(*) FROM business_members")?,
        services: q("SELECT count(*) FROM business_services")?,
        appointments: q("SELECT count(*) FROM business_appointments")?,
        tasks: q("SELECT count(*) FROM business_tasks")?,
        knowledge_docs: q("SELECT count(*) FROM knowledge_documents WHERE status <> 'withdrawn'")?,
        analytics_artifacts: q("SELECT count(*) FROM analytics_artifacts")?,
        pending_approvals,
        intake_records,
        rules: q("SELECT count(*) FROM business_rules")?,
    })
}

pub(crate) fn active_scenario_meta(
    conn: &Connection,
) -> BusinessResult<(Option<String>, Option<i64>)> {
    let row: Option<(String, i64)> = conn
        .query_row(
            "SELECT manifest_json, installed_at
             FROM business_template_installs
             ORDER BY installed_at DESC, rowid DESC
             LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((manifest_raw, installed_at)) = row else {
        return Ok((None, None));
    };
    let parsed: Value = serde_json::from_str(&manifest_raw).unwrap_or_else(|_| json!({}));
    let pack_id = parsed
        .get("scenarioPackId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let loaded_at = parsed
        .get("scenarioLoadedAt")
        .and_then(Value::as_i64)
        .or_else(|| pack_id.as_ref().map(|_| installed_at));
    Ok((pack_id, loaded_at))
}

// ============================================================================
// HTTP Handlers
// ============================================================================

pub(crate) async fn list_scenarios(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let conn = state.read_connection()?;
        let actor = verify_live_principal(&conn, &principal)?;
        if !actor.has_any_business_access() {
            return Err(BusinessError::forbidden(
                "forbidden_business_role",
                "当前账号未授予业务工作区访问权限",
            ));
        }
        let now = now_ms()?;
        let (active_pack_id, active_loaded_at) = active_scenario_meta(&conn)?;
        let live_counts = compute_live_counts(&conn, now)?;
        let packs = scenario_catalog();
        Ok(Json(json!({
            "activePackId": active_pack_id,
            "activeLoadedAt": active_loaded_at,
            "liveCounts": live_counts,
            "packs": packs,
        })))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

pub(crate) async fn load_scenario(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    Path(pack_id): Path<String>,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let result = load_scenario_sync(&state, &principal, pack_id.trim())?;
        Ok(Json(result))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

pub(crate) async fn reset_scenario(
    State(state): State<Snapshot>,
    principal: RequestPrincipal,
    body: Option<Json<ResetScenarioRequest>>,
) -> BusinessResult<Json<Value>> {
    spawn_blocking(move || {
        let mode = body
            .and_then(|Json(r)| r.mode)
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "vivian_clean_template".to_owned());
        if mode != "vivian_clean_template" && mode != "blank" {
            return Err(BusinessError::bad_request(
                "invalid_reset_mode",
                "mode 仅支持 vivian_clean_template 或 blank",
            ));
        }
        let result = load_scenario_sync(&state, &principal, &mode)?;
        Ok(Json(result))
    })
    .await
    .map_err(|_| BusinessError::internal())?
}

// ============================================================================
// Core Transactional Loader
// ============================================================================

fn load_scenario_sync(
    state: &Snapshot,
    principal: &RequestPrincipal,
    pack_id: &str,
) -> BusinessResult<Value> {
    let title = match pack_id {
        "vivian_flagship_day" => "Vivian 旗舰店 · 完整运营日",
        "vivian_renewal_sprint" => "季度续费冲刺 & 审批演练",
        "vivian_pilates_peak" => "周末普拉提满课排班 & 冲突调度",
        "vivian_analytics_density" => "经营分析 · 高密度压测包",
        "vivian_clean_template" => "纯净 Vivian 模板",
        "blank" => "空白业务工作区",
        _ => {
            return Err(BusinessError::not_found(
                "unknown_scenario_pack",
                format!("未找到场景包: {pack_id}"),
            ));
        }
    };

    let mut conn = state.write_connection()?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut actor = verify_live_principal(&tx, principal)?;
    actor.require_human_interactive()?;
    actor.require_admin_or_manager()?;

    let now = now_ms()?;

    // 1. Clean operational demo tables while STRICTLY preserving auth_user, auth_session,
    //    auth_approval_keys, and auth_agent_tokens!
    clean_operational_tables(&tx)?;

    // 2. Install base template (`vivian_club` or `blank`) and annotate active `scenarioPackId`.
    let template_kind = if pack_id == "blank" {
        TemplateKind::Blank
    } else {
        TemplateKind::VivianClub
    };
    let install_out = template::apply_install(&tx, template_kind, &actor.user_id, now)?;
    if let Some(install_id) = install_out.get("installId").and_then(Value::as_str) {
        let existing_manifest: String = tx
            .query_row(
                "SELECT manifest_json FROM business_template_installs WHERE install_id=?1",
                [install_id],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or_else(|| "{}".into());
        let mut parsed: Value =
            serde_json::from_str(&existing_manifest).unwrap_or_else(|_| json!({}));
        if let Some(obj) = parsed.as_object_mut() {
            obj.insert("scenarioPackId".into(), json!(pack_id));
            obj.insert("scenarioLoadedAt".into(), json!(now));
        }
        let updated_manifest = serde_json::to_string(&parsed).unwrap_or(existing_manifest);
        tx.execute(
            "UPDATE business_template_installs SET manifest_json=?1 WHERE install_id=?2",
            params![updated_manifest, install_id],
        )?;
    }
    actor.business_roles.insert("owner".to_owned());

    // 3. Seed scenario-specific rich operational entities, KB docs, artifacts & live CSCAP approvals.
    match pack_id {
        "vivian_flagship_day" => seed_flagship_day(&tx, &actor, now)?,
        "vivian_renewal_sprint" => seed_renewal_sprint(&tx, &actor, now)?,
        "vivian_pilates_peak" => seed_pilates_peak(&tx, &actor, now)?,
        "vivian_analytics_density" => seed_analytics_density(&tx, &actor, now)?,
        "vivian_clean_template" | "blank" => {}
        _ => unreachable!(),
    }

    // 4. Record audit entry for scenario load.
    let counts = compute_live_counts(&tx, now)?;
    write_audit_log(
        &tx,
        "scenario.load",
        "R1",
        &actor,
        "scenario",
        None,
        None,
        "scenario",
        pack_id,
        &format!("加载业务场景包「{title}」({pack_id})"),
        &json!({
            "packId": pack_id,
            "counts": counts,
            "preservedAuthAndKeys": true,
        }),
        "executed",
        now,
    )?;

    tx.commit()?;

    Ok(json!({
        "ok": true,
        "packId": pack_id,
        "title": title,
        "loadedAt": now,
        "counts": counts,
        "preservedAuthAndKeys": true,
    }))
}

fn clean_operational_tables(tx: &Transaction<'_>) -> BusinessResult<()> {
    // Delete KB scenario FTS5 postings first (contentless_delete=1 requires explicit rowid delete).
    let scn_chunk_ids: Vec<i64> = {
        let mut stmt = tx.prepare(
            "SELECT chunk_id FROM kb_chunks WHERE kb_id LIKE 'kb_scn_%' OR doc_id LIKE 'doc_scn_%'",
        )?;
        stmt.query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?
    };
    if !scn_chunk_ids.is_empty() {
        let mut del_fts = tx.prepare_cached("DELETE FROM kb_chunks_fts WHERE rowid=?1")?;
        for cid in scn_chunk_ids {
            del_fts.execute([cid])?;
        }
    }

    // Delete in strict FK-safe order; NEVER touch auth_user, auth_session,
    // auth_approval_keys, or auth_agent_tokens!
    tx.execute_batch(
        "DELETE FROM kb_chunks WHERE kb_id LIKE 'kb_scn_%' OR doc_id LIKE 'doc_scn_%';
         DELETE FROM knowledge_documents WHERE kb_id LIKE 'kb_scn_%' OR doc_id LIKE 'doc_scn_%';
         DELETE FROM knowledge_folders WHERE kb_id LIKE 'kb_scn_%';
         DELETE FROM knowledge_spaces WHERE kb_id LIKE 'kb_scn_%';
         DELETE FROM file_links WHERE link_id LIKE 'lnk_scn_%' OR file_id LIKE 'file_scn_%' OR target_id LIKE 'doc_scn_%';
         DELETE FROM file_versions WHERE version_id LIKE 'ver_scn_%' OR file_id LIKE 'file_scn_%';
         DELETE FROM analytics_artifacts WHERE artifact_id LIKE 'art_scn_%';
         DELETE FROM business_rule_runs;
         DELETE FROM business_rules;
         DELETE FROM business_appointments;
         DELETE FROM business_tasks;
         DELETE FROM business_members;
         DELETE FROM business_employees;
         DELETE FROM business_services;
         DELETE FROM business_teams;
         DELETE FROM business_role_bindings;
         DELETE FROM business_definition_revisions;
         DELETE FROM business_definitions;
         DELETE FROM business_template_installs;
         DELETE FROM approval_intents;
         DELETE FROM business_audit_log;
         DELETE FROM command_receipts;
         DELETE FROM salami_rate_buckets;
         DELETE FROM business_field_index;
         DELETE FROM business_record_links;
         DELETE FROM app_records WHERE space_id IN ('business_workspace', 'biz_workspace');
         DELETE FROM app_changes WHERE space_id IN ('business_workspace', 'biz_workspace');
         DELETE FROM durable_jobs WHERE space_id IN ('business_workspace', 'biz_workspace');",
    )?;
    Ok(())
}

// ============================================================================
// Reusable Seeding Primitives
// ============================================================================

struct EmpSeed<'a> {
    id: &'a str,
    account_id: Option<&'a str>,
    name: &'a str,
    role: &'a str,
    team_id: &'a str,
    phone: &'a str,
    email: &'a str,
}

fn insert_employee(tx: &Transaction<'_>, e: &EmpSeed<'_>, ts: i64) -> BusinessResult<()> {
    tx.prepare_cached(
        "INSERT INTO business_employees(
            employee_id, account_id, name, role, team_id, phone, email,
            status, custom_json, revision, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'active', '{}', 1, ?8, ?8)",
    )?
    .execute(params![
        e.id,
        e.account_id,
        e.name,
        e.role,
        e.team_id,
        e.phone,
        e.email,
        ts,
    ])?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn insert_member(
    tx: &Transaction<'_>,
    member_id: &str,
    account_id: Option<&str>,
    name: &str,
    phone: &str,
    email: &str,
    tier: &str,
    status: &str,
    owner_employee_id: Option<&str>,
    expires_on: Option<&str>,
    notes: &str,
    custom: &Value,
    ts: i64,
) -> BusinessResult<()> {
    let custom_json = serde_json::to_string(custom).unwrap_or_else(|_| "{}".into());
    tx.prepare_cached(
        "INSERT INTO business_members(
            member_id, account_id, name, phone, email, tier, status,
            owner_employee_id, expires_on, notes, custom_json, revision, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 1, ?12, ?12)",
    )?
    .execute(params![
        member_id,
        account_id,
        name,
        phone,
        email,
        tier,
        status,
        owner_employee_id,
        expires_on,
        notes,
        custom_json,
        ts,
    ])?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn insert_custom_service(
    tx: &Transaction<'_>,
    service_id: &str,
    name: &str,
    name_en: &str,
    module_key: &str,
    description: &str,
    unit_minutes: i64,
    default_capacity: i64,
    price_cents: i64,
    ts: i64,
) -> BusinessResult<()> {
    tx.prepare_cached(
        "INSERT INTO business_services(
            service_id, name, name_en, module_key, description,
            unit_minutes, default_capacity, price_cents, status,
            universal_id, origin, custom_json, revision, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'active', NULL, 'custom', '{}', 1, ?9, ?9)",
    )?
    .execute(params![
        service_id,
        name,
        name_en,
        module_key,
        description,
        unit_minutes,
        default_capacity,
        price_cents,
        ts,
    ])?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn insert_appointment(
    tx: &Transaction<'_>,
    appointment_id: &str,
    service_id: &str,
    member_id: &str,
    coach_employee_id: &str,
    start_at: i64,
    end_at: i64,
    capacity: i64,
    seats_booked: i64,
    status: &str,
    notes: &str,
    cancel_reason: Option<&str>,
    created_by: &str,
    ts: i64,
) -> BusinessResult<()> {
    tx.prepare_cached(
        "INSERT INTO business_appointments(
            appointment_id, service_id, member_id, coach_employee_id,
            start_at, end_at, capacity, seats_booked, status, notes,
            cancel_reason, revision, created_by, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 1, ?12, ?13, ?13)",
    )?
    .execute(params![
        appointment_id,
        service_id,
        member_id,
        coach_employee_id,
        start_at,
        end_at,
        capacity,
        seats_booked,
        status,
        notes,
        cancel_reason,
        created_by,
        ts,
    ])?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn insert_task(
    tx: &Transaction<'_>,
    task_id: &str,
    title: &str,
    description: &str,
    status: &str,
    priority: &str,
    assignee_employee_id: Option<&str>,
    member_id: Option<&str>,
    due_at: Option<i64>,
    completed_at: Option<i64>,
    created_by: &str,
    ts: i64,
) -> BusinessResult<()> {
    let completed_by = completed_at.map(|_| created_by);
    tx.prepare_cached(
        "INSERT INTO business_tasks(
            task_id, title, description, status, priority, assignee_employee_id,
            member_id, due_at, completed_at, completed_by, revision, created_by, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 1, ?11, ?12, ?12)",
    )?
    .execute(params![
        task_id,
        title,
        description,
        status,
        priority,
        assignee_employee_id,
        member_id,
        due_at,
        completed_at,
        completed_by,
        created_by,
        ts,
    ])?;
    Ok(())
}

fn insert_intake_record(
    tx: &Transaction<'_>,
    record_id: &str,
    member_id: &str,
    goal: &str,
    allergies: &str,
    actor_user_id: &str,
    ts: i64,
) -> BusinessResult<()> {
    let body_json = serde_json::to_string(&json!({
        "goal": goal,
        "allergies": allergies,
    }))
    .unwrap_or_else(|_| "{}".into());

    tx.prepare_cached(
        "INSERT INTO app_records(
            space_id, collection, record_id, subject_id, unique_key,
            revision, body_json, updated_by, updated_at, deleted_at
         ) VALUES (?1, 'member_intake', ?2, ?3, NULL, 1, ?4, ?5, ?6, NULL)",
    )?
    .execute(params![
        BUSINESS_WORKSPACE_SPACE_ID,
        record_id,
        member_id,
        body_json,
        actor_user_id,
        ts,
    ])?;

    tx.prepare_cached(
        "INSERT INTO business_field_index(
            space_id, object_id, field_id, val_text, val_num, record_id, subject_id, updated_at
         ) VALUES (?1, 'member_intake', 'goal', ?2, NULL, ?3, ?4, ?5)",
    )?
    .execute(params![
        BUSINESS_WORKSPACE_SPACE_ID,
        goal,
        record_id,
        member_id,
        ts,
    ])?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn insert_rule(
    tx: &Transaction<'_>,
    rule_id: &str,
    name: &str,
    event_kind: &str,
    watch_fields: &[&str],
    filter_ast: &Value,
    action_command_id: &str,
    action_template: &Value,
    enabled: bool,
    actor_user_id: &str,
    ts: i64,
) -> BusinessResult<()> {
    let watch_json = serde_json::to_string(watch_fields).unwrap_or_else(|_| "[]".into());
    let filter_json = serde_json::to_string(filter_ast).unwrap_or_else(|_| "{}".into());
    let action_json = serde_json::to_string(action_template).unwrap_or_else(|_| "{}".into());
    tx.prepare_cached(
        "INSERT INTO business_rules(
            rule_id, definition_id, object_id, name, event_kind,
            watch_fields_json, filter_ast_json, action_command_id, action_template_json,
            enabled, revision, max_per_hour, cycle_trips, paused_reason,
            created_by, created_at, updated_at
         ) VALUES (?1, 'workspace', 'member_intake', ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, 60, 0, NULL, ?9, ?10, ?10)",
    )?
    .execute(params![
        rule_id,
        name,
        event_kind,
        watch_json,
        filter_json,
        action_command_id,
        action_json,
        i64::from(enabled),
        actor_user_id,
        ts,
    ])?;
    Ok(())
}

struct KbDocSeed<'a> {
    doc_id: &'a str,
    folder_id: &'a str,
    title: &'a str,
    rel_path: &'a str,
    visibility_scope: &'a str,
    published: bool,
    tags: &'a [&'a str],
    markdown: &'a str,
}

fn ensure_kb_space_and_folders(
    tx: &Transaction<'_>,
    actor_user_id: &str,
    now: i64,
) -> BusinessResult<()> {
    tx.execute(
        "INSERT OR IGNORE INTO knowledge_spaces(
            kb_id, space_id, name, description, default_visibility, created_by, created_at, updated_at
         ) VALUES ('kb_scn_vivian', ?1, 'Vivian Club 旗舰店知识库', '会员服务规范、应急 SOP、排班手册与经营策略统一知识库', 'staff_published', ?2, ?3, ?3)",
        params![BUSINESS_WORKSPACE_SPACE_ID, actor_user_id, now],
    )?;
    for (idx, (fid, name)) in [
        ("fld_scn_handbook", "handbook"),
        ("fld_scn_pilates", "pilates"),
        ("fld_scn_pet", "pet"),
        ("fld_scn_sop", "sop"),
        ("fld_scn_strategy", "strategy"),
        ("fld_scn_events", "events"),
    ]
    .iter()
    .enumerate()
    {
        tx.execute(
            "INSERT OR IGNORE INTO knowledge_folders(folder_id, kb_id, parent_id, name, sort_order, created_at)
             VALUES (?1, 'kb_scn_vivian', NULL, ?2, ?3, ?4)",
            params![fid, name, idx as i64, now],
        )?;
    }
    Ok(())
}

fn seed_kb_doc(
    tx: &Transaction<'_>,
    doc: &KbDocSeed<'_>,
    actor_user_id: &str,
    now: i64,
) -> BusinessResult<()> {
    let suffix = doc.doc_id.strip_prefix("doc_scn_").unwrap_or(doc.doc_id);
    let file_id = format!("file_scn_{suffix}");
    let version_id = format!("ver_scn_{suffix}_v1");
    let link_id = format!("lnk_scn_{suffix}");
    let digest = sha256_hex(doc.markdown.as_bytes());
    let size_bytes = doc.markdown.len() as i64;
    let status = if doc.published { "published" } else { "draft" };
    let published_ver = if doc.published {
        Some(version_id.as_str())
    } else {
        None
    };
    let tags_json = serde_json::to_string(doc.tags).unwrap_or_else(|_| "[]".into());

    tx.prepare_cached(
        "INSERT INTO file_versions(
            version_id, file_id, parent_version_id, blob_key, size_bytes, mime, digest, created_by, created_at
         ) VALUES (?1, ?2, NULL, ?3, ?4, 'text/markdown', ?5, ?6, ?7)",
    )?
    .execute(params![
        version_id,
        file_id,
        format!("scenario/{}", doc.rel_path),
        size_bytes,
        digest,
        actor_user_id,
        now,
    ])?;

    tx.prepare_cached(
        "INSERT INTO knowledge_documents(
            doc_id, kb_id, folder_id, file_id, title, rel_path,
            current_version_id, published_version_id, visibility_scope, status,
            tags_json, created_by, created_at, updated_at
         ) VALUES (?1, 'kb_scn_vivian', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12)",
    )?
    .execute(params![
        doc.doc_id,
        doc.folder_id,
        file_id,
        doc.title,
        doc.rel_path,
        version_id,
        published_ver,
        doc.visibility_scope,
        status,
        tags_json,
        actor_user_id,
        now,
    ])?;

    tx.prepare_cached(
        "INSERT INTO file_links(
            link_id, file_id, version_id, follow_policy, target_type, target_id,
            scope_kind, subject_id, created_by, status, created_at
         ) VALUES (?1, ?2, ?3, 'published', 'knowledge_document', ?4, ?5, NULL, ?6, 'active', ?7)",
    )?
    .execute(params![
        link_id,
        file_id,
        version_id,
        doc.doc_id,
        doc.visibility_scope,
        actor_user_id,
        now,
    ])?;

    let chunks = chunk_text(doc.markdown, DEFAULT_MAX_CHUNK_CHARS);
    index_document_version(
        tx,
        doc.doc_id,
        &version_id,
        "kb_scn_vivian",
        doc.visibility_scope,
        doc.title,
        doc.rel_path,
        &chunks,
        now,
    )?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn insert_analytics_artifact(
    tx: &Transaction<'_>,
    artifact_id: &str,
    title: &str,
    subtitle: &str,
    chart_kind: &str,
    sql_text: &str,
    table_refs: &[&str],
    actor_user_id: &str,
    now: i64,
) -> BusinessResult<()> {
    let spec = json!({
        "kind": chart_kind,
        "title": title,
        "subtitle": subtitle,
        "timezone": "Asia/Shanghai",
        "asOfMs": now,
        "truncated": false,
        "sql": sql_text,
    });
    let refs: Vec<Value> = table_refs
        .iter()
        .map(|tbl| {
            json!({
                "datasetId": format!("table:{tbl}"),
                "tableName": tbl,
                "snapshotVersion": "scenario",
                "asOfMs": now,
            })
        })
        .collect();
    let digest = sha256_hex(format!("{artifact_id}|{sql_text}").as_bytes());
    tx.prepare_cached(
        "INSERT INTO analytics_artifacts(
            artifact_id, revision, actor_id, scope_kind, scope_id, title,
            spec_json, dataset_refs_json, sql_text, params_json,
            result_digest, as_of_ms, created_at, updated_at
         ) VALUES (?1, 1, ?2, 'enterprise', '', ?3, ?4, ?5, ?6, '{}', ?7, ?8, ?8, ?8)",
    )?
    .execute(params![
        artifact_id,
        actor_user_id,
        title,
        serde_json::to_string(&spec).unwrap_or_else(|_| "{}".into()),
        serde_json::to_string(&refs).unwrap_or_else(|_| "[]".into()),
        sql_text,
        digest,
        now,
    ])?;
    Ok(())
}

fn seed_pending_approval(
    tx: &Transaction<'_>,
    actor: &VerifiedActor,
    pack_id: &str,
    command_id: &str,
    input: &Value,
    now: i64,
) -> BusinessResult<String> {
    let proposer = VerifiedActor {
        instance_id: actor.instance_id.clone(),
        user_id: actor.user_id.clone(),
        session_id: format!("pi:scenario:{pack_id}"),
        auth_role: actor.auth_role.clone(),
        business_roles: actor.business_roles.clone(),
        principal: PrincipalKind::PiServerRun {
            run_id: format!("scenario:{pack_id}"),
        },
    };
    let created =
        gateway::create_pending_approval_in_tx(tx, &proposer, command_id, input, "scenario", now)?;
    // Give human reviewers a comfortable 30-minute window to inspect & confirm seeded scenario approvals.
    tx.execute(
        "UPDATE approval_intents SET expires_at=?1 WHERE approval_id=?2",
        params![now + SCENARIO_APPROVAL_TTL_MS, created.approval_id],
    )?;
    Ok(created.approval_id)
}

// ============================================================================
// Standard SQL Definitions (100% ANSI SQL — Valid on BOTH SQLite & DuckDB-Wasm)
// ============================================================================

pub(crate) const SQL_TIER_PIE: &str = "SELECT tier, COUNT(*) AS member_count
FROM business_members
WHERE status <> 'archived'
GROUP BY tier
ORDER BY member_count DESC";

pub(crate) const SQL_SERVICE_REVENUE_BAR: &str = "SELECT s.name AS service_name,
       COUNT(a.appointment_id) AS bookings,
       ROUND(SUM(s.price_cents * a.seats_booked) / 100.0, 2) AS revenue_yuan
FROM business_appointments a
JOIN business_services s ON s.service_id = a.service_id
WHERE a.status IN ('scheduled', 'completed')
GROUP BY s.service_id, s.name
ORDER BY revenue_yuan DESC";

pub(crate) const SQL_SCHEDULE_TABLE: &str = "SELECT e.name AS coach_name,
       e.role AS role,
       COUNT(a.appointment_id) AS scheduled_sessions,
       COALESCE(SUM(a.seats_booked), 0) AS total_seats
FROM business_employees e
LEFT JOIN business_appointments a
  ON a.coach_employee_id = e.employee_id AND a.status = 'scheduled'
WHERE e.status = 'active'
GROUP BY e.employee_id, e.name, e.role
ORDER BY scheduled_sessions DESC, e.name ASC";

const SQL_COHORT_LINE: &str = "SELECT tier, status, COUNT(*) AS total_members
FROM business_members
GROUP BY tier, status
ORDER BY tier ASC, total_members DESC";

// ============================================================================
// Canonical Rich Chinese Markdown KB Documents
// ============================================================================

fn flagship_kb_docs() -> Vec<KbDocSeed<'static>> {
    vec![
        KbDocSeed {
            doc_id: "doc_scn_membership_handbook",
            folder_id: "fld_scn_handbook",
            title: "Vivian Club 会员等级与权益手册",
            rel_path: "handbook/会员等级与权益手册.md",
            visibility_scope: "member_published",
            published: true,
            tags: &["会员权益", "黑卡", "VIP", "手册"],
            markdown: r#"# Vivian Club 会员等级与权益手册

## 1. 四级会员体系概览
Vivian Club 为会员提供银卡（Silver）、金卡（Gold）、贵宾（VIP）与黑卡（Black）四个年度会籍等级：
- **银卡（Silver）**：享受全馆 5 项核心服务标准预约权、生日月 1 次免费皮肤检测。
- **金卡（Gold）**：享受核心项目 92 折礼遇、每月 2 次普拉提小班优先候补与免费手部护理。
- **贵宾（VIP）**：配备专属会籍顾问、享受 88 折礼遇、每月 1 次免费宠物基础洗护或精油舒缓加项、提前 14 天锁定热门教练时段。
- **黑卡（Black）**：全年不限次私人茶室与静谧泊车、82 折礼遇、专属珠宝与高定穿搭外借鉴赏、每季度闭门香氛沙龙与一对一康复评估优先权。

## 2. 会籍续费与升级礼遇
- 会员到期前 14 天内完成续费，可保留连续在籍年限并获赠 1 次 ¥680 面部屏障修护体验券。
- 年度累计消费达标后可由专属顾问发起升级，原剩余权益按日折算顺延不作废。

## 3. 携友体验与预约须知
- VIP 与黑卡会员每季度享有 2 张同行闺蜜体验礼券，需提前 24 小时向顾问报备同行人姓名及过敏史。
"#,
        },
        KbDocSeed {
            doc_id: "doc_scn_pilates_guide",
            folder_id: "fld_scn_pilates",
            title: "普拉提与瑜伽课前准备及改约须知",
            rel_path: "pilates/普拉提与瑜伽课前准备及改约须知.md",
            visibility_scope: "member_published",
            published: true,
            tags: &["普拉提", "瑜伽", "改约", "候补"],
            markdown: r#"# 普拉提与瑜伽课前准备及改约须知

## 1. 课前着装与健康筛查
- 请穿着贴身运动服及防滑五指袜入场；门店前台常备全新防滑袜可供取用。
- 产后修复、脊柱侧弯或近期有外科手术史的会员，首次上核心床器械课前必须完成教练 15 分钟体态评估并建档。
- 课前 1 小时避免饱腹进食，建议提前 10 分钟到达馆内热身。

## 2. 小班容量与候补递补机制
- 核心床小班课标准容量为 **4 人满班（4/4）**，以确保教练对每一位学员的动作纠偏精度。
- 满班后会员可加入候补队列；若有学员在开课前退课，系统按候补登记先后顺序依次通知递补。

## 3. 改约、取消与爽约政策
- 开课前 **12 小时以上** 可免费改约或取消，不扣除课时。
- 开课前 **12 小时以内** 临时取消或未到场（no_show），将扣除 1 节对应课时；如因突发医疗原因，凭就诊记录可由主管特批免扣一次。
"#,
        },
        KbDocSeed {
            doc_id: "doc_scn_pet_vaccine",
            folder_id: "fld_scn_pet",
            title: "宠物生活部洗护疫苗与健康查验须知",
            rel_path: "pet/宠物生活部洗护疫苗与健康查验须知.md",
            visibility_scope: "member_published",
            published: true,
            tags: &["宠物洗护", "疫苗", "健康查验"],
            markdown: r#"# 宠物生活部洗护疫苗与健康查验须知

## 1. 入馆疫苗查验硬性要求
- 为保障全部会员爱宠安全，所有预约洗护与日间陪伴服务的犬猫必须持有 **12 个月内有效狂犬疫苗及核心联苗接种记录**。
- 首次到店需出示纸质免疫本或电子疫苗卡照片，由宠物主理人录入会员备注档。

## 2. 洗护前皮肤与应激评估
- 入浴前 5 分钟需完成耳道、脚垫与皮肤红斑检查；若发现明显真菌感染、开放性创口或严重发烧症状，须暂停洗护并建议先行就医。
- 对吹风机噪音敏感的柯基、比熊等犬种，启用静音烘干箱与低温分段吹干流程，并标注在档案偏好中。

## 3. 接送与日间照护时段
- 会员在馆内进行美容或普拉提期间，宠物可享受最长 3 小时免费舒适等候区照护。
"#,
        },
        KbDocSeed {
            doc_id: "doc_scn_skincare_sop",
            folder_id: "fld_scn_sop",
            title: "敏感肌护理与过敏应急处理 SOP",
            rel_path: "sop/敏感肌护理与过敏应急处理SOP.md",
            visibility_scope: "staff_published",
            published: true,
            tags: &["敏感肌", "过敏", "应急SOP", "美容护肤"],
            markdown: r#"# 敏感肌护理与过敏应急处理 SOP（员工内部规范）

## 1. 术前强制核查清单（三核对）
在开始任何面部护理或精油芳疗项目前，美容顾问与护理师必须核对会员建档问卷（`member_intake`）中的 `allergies` 字段：
1. **成分禁忌核对**：确认是否存在酒精、香精、视黄醇、水杨酸、海藻或特定植物精油（如肉桂、柑橘光敏类）过敏史。
2. **皮肤状态核对**：有玫瑰痤疮急性期、近期光电医美术后 14 天内、或正在使用处方外用药膏者，严禁使用去角质、热喷及高浓度酸类产品。
3. **耳后皮试**：新引入院线精华或春季芳疗复方精油，对敏感肌会员必须先于耳后涂抹观察 10 分钟无红痒再上脸。

## 2. 护理中泛红、刺痛与过敏分级应急处置
一旦会员反馈面部灼热、刺痛、瘙痒或肉眼可见急性红斑/风团，**立即执行黄金 5 分钟处置流程**：
- **第一步（0–1 分钟）立刻停用与温和清除**：立即中止仪器与产品操作，使用 **4℃–8℃ 低温无菌生理盐水** 浸湿医用无菌纱布轻柔按压清除残留膏体，严禁反复用力擦拭或热水清洗。
- **第二步（1–3 分钟）冷敷镇静**：使用冷藏医用神经酰胺修护敷料或无菌冷喷进行 **15 分钟低温冷敷**，同步安抚会员情绪并拍照留存皮损变化（征得会员同意）。
- **第三步（3–5 分钟）分级上报与医疗转介**：
  - **轻度（局部泛红无水肿）**：护理师完成冷敷后由首席美容顾问苏晴复查，赠送医用舒缓特护小样，24 小时内电话回访并写入跟进任务。
  - **中重度（大面积风团、眼睑嘴唇肿胀、呼吸不畅）**：**立刻通知当班运营经理林婉清并呼叫 120 / 陪同前往三甲医院皮肤科急诊**，严禁门店人员私自给会员服用抗组胺或激素类药物！

## 3. 事后复盘与系统留痕
- 当日必须在任务系统新建高优先级复盘与 24 小时回访任务，并将致敏批次号与成分更新至该会员的 `allergies` 字段。
- 涉及费用减免或取消后续预约时，按规范发起 CSCAP 审批单由主管确认。
"#,
        },
        KbDocSeed {
            doc_id: "doc_scn_renewal_policy",
            folder_id: "fld_scn_sop",
            title: "会籍续费、转卡与退费审批规范",
            rel_path: "sop/会籍续费转卡与退费审批规范.md",
            visibility_scope: "staff_published",
            published: true,
            tags: &["续费", "转卡", "退费", "CSCAP审批"],
            markdown: r#"# 会籍续费、转卡与退费审批规范

## 1. 到期续费跟进节奏（T-14 / T-7 / T-3）
- **T-14 天**：系统筛出到期名单，顾问发送年度服务回顾与续费专属礼遇，创建续费跟进任务。
- **T-7 天**：若未明确续费意向，由主管复盘服务满意度；当单一顾问到期跟进超过 6 人时，须发起 `member.batch_assign` CSCAP 审批进行跨顾问负载均衡。
- **T-3 天**：由运营经理林婉清直接致电黑卡与 VIP 会员确认是否需要暂停（paused）或延期。

## 2. 会籍转卡规则
- 仅未过期且剩余有效天数 >= 60 天的金卡及以上会籍允许办理一次直系亲属或指定好友转卡，收取 5% 档案变更服务费。
- 转卡后原会员私有健康问卷与过敏记录不继承，新持卡人须重新签署建档问卷。

## 3. 退费红线与 CSCAP 审批权限
- **7 天冷静期未消费**：全额原路退回，需运营经理复核签批。
- **已开卡消费退费**：按已享项目正价（非折扣价）扣除后退还余额，并扣除 10% 违约手续费；会员归档（`member.archive`）与批量变更属于 **R2 高风险操作**，AI 助手仅可生成待确认提案，必须由真人管理员经 P-256 审批签名确认后生效。
"#,
        },
        KbDocSeed {
            doc_id: "doc_scn_owner_strategy",
            folder_id: "fld_scn_strategy",
            title: "2027 旗舰店毛利结构与私域增长策略",
            rel_path: "strategy/2027旗舰店毛利结构与私域增长策略.md",
            visibility_scope: "owner_private",
            published: true,
            tags: &["毛利结构", "私域增长", "馆主私密"],
            markdown: r#"# 2027 旗舰店毛利结构与私域增长策略（馆主私密）

## 1. 核心品类毛利率目标
- **美容护肤与芳疗沙龙**：目标综合毛利率 **74%**，通过院线定制套盒提升客单价与复购率。
- **普拉提与瑜伽**：目标综合毛利率 **62%**，核心杠杆在于将工作日 14:00–17:00 非高峰时段小班满座率从 58% 提升至 80%。
- **珠宝与私人穿搭顾问**：高客单高粘性品类，目标带动黑卡续费率稳定在 **91% 以上**。

## 2. 私域裂变与老带新激励
- 2027 Q1 重点围绕春季香氛沙龙与黑卡品鉴会，鼓励每位黑卡会员携 1 位高净值闺蜜参与，目标转化 12 名新增 VIP/黑卡会员。
- 严禁向普通员工或会员外泄本策略文档中的成本结构与单客返佣系数。
"#,
        },
        KbDocSeed {
            doc_id: "doc_scn_spring_draft",
            folder_id: "fld_scn_events",
            title: "2027 春季香氛沙龙与黑卡品鉴会策划案（草稿）",
            rel_path: "events/2027春季香氛沙龙与黑卡品鉴会策划案.md",
            visibility_scope: "staff_published",
            published: false,
            tags: &["春季沙龙", "芳疗", "草稿"],
            markdown: r#"# 2027 春季香氛沙龙与黑卡品鉴会策划案（草稿）

## 1. 活动定位与邀约名单
- 主题：**柔焦花园 · 春日芳疗与高级珠宝私享午茶**
- 邀约规模：限量 12 席（优先定向邀约 4 位黑卡会员 + 8 位高活跃 VIP 会员）。
- 新增体验项目：`春季精油芳疗沙龙`（75 分钟，单席 ¥499，黑卡会员免单体验）。

## 2. 筹备待办事项（待发布前核验）
- 提前核验受邀名单中的敏感肌与精油过敏禁忌（特别注意玫瑰痤疮与柑橘类精油忌用人群）。
- 珠宝穿搭顾问陆星辰准备 6 套春季珍珠与祖母绿搭配展品。
"#,
        },
    ]
}

// ============================================================================
// Pack 1: vivian_flagship_day
// ============================================================================

fn seed_flagship_day(tx: &Transaction<'_>, actor: &VerifiedActor, now: i64) -> BusinessResult<()> {
    projections::ensure_business_space(tx, BUSINESS_WORKSPACE_SPACE_ID, &actor.user_id, now)?;

    // 1. Add 1 custom service -> total 6 services (5 core template + 1 custom).
    insert_custom_service(
        tx,
        "svc_aroma",
        "春季精油芳疗沙龙",
        "Spring Botanical Aroma Salon",
        "beauty",
        "法式植物精油定制调香与肩颈面部舒缓芳疗（限量小班私享）",
        75,
        6,
        49900,
        now - 10 * 86_400_000,
    )?;

    // 2. 10 employees across all 6 departments.
    let employees = [
        EmpSeed {
            id: "emp_lin",
            account_id: Some(actor.user_id.as_str()),
            name: "林婉清",
            role: "manager",
            team_id: "team_ops",
            phone: "13800101001",
            email: "wanqing.lin@vivian.club",
        },
        EmpSeed {
            id: "emp_su",
            account_id: None,
            name: "苏晴",
            role: "consultant",
            team_id: "team_beauty",
            phone: "13800101002",
            email: "qing.su@vivian.club",
        },
        EmpSeed {
            id: "emp_xu",
            account_id: None,
            name: "许安然",
            role: "consultant",
            team_id: "team_beauty",
            phone: "13800101003",
            email: "anran.xu@vivian.club",
        },
        EmpSeed {
            id: "emp_zhou",
            account_id: None,
            name: "周明远",
            role: "coach",
            team_id: "team_pilates",
            phone: "13800101004",
            email: "mingyuan.zhou@vivian.club",
        },
        EmpSeed {
            id: "emp_gu",
            account_id: None,
            name: "顾嘉禾",
            role: "coach",
            team_id: "team_pilates",
            phone: "13800101005",
            email: "jiahe.gu@vivian.club",
        },
        EmpSeed {
            id: "emp_chen",
            account_id: None,
            name: "陈思源",
            role: "mentor",
            team_id: "team_academy",
            phone: "13800101006",
            email: "siyuan.chen@vivian.club",
        },
        EmpSeed {
            id: "emp_shen",
            account_id: None,
            name: "沈小满",
            role: "staff",
            team_id: "team_pet",
            phone: "13800101007",
            email: "xiaoman.shen@vivian.club",
        },
        EmpSeed {
            id: "emp_lu",
            account_id: None,
            name: "陆星辰",
            role: "stylist",
            team_id: "team_styling",
            phone: "13800101008",
            email: "xingchen.lu@vivian.club",
        },
        EmpSeed {
            id: "emp_han",
            account_id: None,
            name: "韩若溪",
            role: "consultant",
            team_id: "team_ops",
            phone: "13800101009",
            email: "ruoxi.han@vivian.club",
        },
        EmpSeed {
            id: "emp_zhao",
            account_id: None,
            name: "赵一鸣",
            role: "ops",
            team_id: "team_ops",
            phone: "13800101010",
            email: "yiming.zhao@vivian.club",
        },
    ];
    for (idx, e) in employees.iter().enumerate() {
        insert_employee(tx, e, now - (30 - idx as i64) * 86_400_000)?;
    }

    // 3. 28 members: 4 black, 8 vip, 10 gold, 6 silver; 5 expiring within 3-14 days, 2 paused, 1 archived.
    // Tuple: (id, name, tier, status, owner_emp, exp_days_offset, notes, skin_or_tag)
    type FlagshipMemberRow<'a> = (
        &'a str,
        &'a str,
        &'a str,
        &'a str,
        &'a str,
        i64,
        &'a str,
        &'a str,
    );
    let members: [FlagshipMemberRow<'_>; 28] = [
        // 4 Black
        (
            "mem_01",
            "沈知微",
            "black",
            "active",
            "emp_lin",
            180,
            "黑卡创始会员；敏感肌轻度玫瑰痤疮史，忌酒精及高浓度果酸；偏好晚宴珍珠珠宝搭配",
            "敏感肌/玫瑰痤疮史",
        ),
        (
            "mem_02",
            "秦书瑶",
            "black",
            "active",
            "emp_lin",
            145,
            "黑卡会员；产后核心修复与肩颈理疗；携柯基犬「年糕」常做静音烘干洗护",
            "产后核心修复/柯基犬",
        ),
        (
            "mem_03",
            "江映月",
            "black",
            "active",
            "emp_lu",
            92,
            "黑卡会员；高定晚宴穿搭与祖母绿鉴赏常客；仅预约上午安静时段",
            "晚宴珠宝搭配",
        ),
        (
            "mem_04",
            "温南枝",
            "black",
            "active",
            "emp_su",
            5,
            "黑卡会员，5 天后到期！重度敏感肌，仅使用冷藏神经酰胺修护系列，重点续费对象",
            "即将到期/敏感肌",
        ),
        // 8 VIP (3 expiring in 3-12 days)
        (
            "mem_05",
            "叶清欢",
            "vip",
            "active",
            "emp_su",
            4,
            "VIP 会员，4 天后到期！关注春季精油芳疗沙龙与面部紧致护理，对柑橘类光敏精油敏感",
            "即将到期/精油敏感",
        ),
        (
            "mem_06",
            "姜明舒",
            "vip",
            "active",
            "emp_su",
            8,
            "VIP 会员，8 天后到期！普拉提核心床固定周课学员，有意升级黑卡",
            "即将到期/普拉提",
        ),
        (
            "mem_07",
            "唐若琳",
            "vip",
            "active",
            "emp_han",
            12,
            "VIP 会员，12 天后到期！产后 8 个月腹直肌修复阶段，偏好周明远总监私教",
            "即将到期/产后修复",
        ),
        (
            "mem_08",
            "许嘉宁",
            "vip",
            "active",
            "emp_xu",
            85,
            "VIP 会员；混合偏干肌，换季易泛红，每月固定两次美容护肤",
            "换季泛红",
        ),
        (
            "mem_09",
            "宋知意",
            "vip",
            "active",
            "emp_zhou",
            120,
            "VIP 会员；普拉提核心塑形与体态矫正，周三周六高频到店",
            "体态矫正",
        ),
        (
            "mem_10",
            "程以宁",
            "vip",
            "active",
            "emp_lu",
            110,
            "VIP 会员；春季职场与晚宴胶囊衣橱规划中，偏好极简铂金饰品",
            "胶囊衣橱",
        ),
        (
            "mem_11",
            "傅浅浅",
            "vip",
            "active",
            "emp_shen",
            76,
            "VIP 会员；家中两只比熊犬每月双次洗护+口腔护理，疫苗记录齐全",
            "比熊犬洗护",
        ),
        (
            "mem_12",
            "白露宁",
            "vip",
            "paused",
            "emp_han",
            65,
            "VIP 会员；因海外出差申请会籍暂停 45 天，下月返沪恢复",
            "出差暂停",
        ),
        // 10 Gold (1 expiring in 10 days, 1 paused)
        (
            "mem_13",
            "何婉容",
            "gold",
            "active",
            "emp_han",
            10,
            "金卡会员，10 天后到期！热衷知识学院财富与美学沙龙，意向续费并升级 VIP",
            "即将到期/知识学院",
        ),
        (
            "mem_14",
            "孟初夏",
            "gold",
            "active",
            "emp_gu",
            130,
            "金卡会员；普拉提小班团课忠实学员，已连续打卡 18 节",
            "团课打卡",
        ),
        (
            "mem_15",
            "夏云溪",
            "gold",
            "active",
            "emp_xu",
            95,
            "金卡会员；熬夜暗沉肤质，偏好温和补水与肩颈精油放松",
            "补水舒缓",
        ),
        (
            "mem_16",
            "梁思语",
            "gold",
            "active",
            "emp_chen",
            140,
            "金卡会员；报名春季女性领导力与艺术鉴赏工作坊",
            "艺术鉴赏",
        ),
        (
            "mem_17",
            "谢语嫣",
            "gold",
            "active",
            "emp_shen",
            88,
            "金卡会员；布偶猫「棉花」每月一次低应激洗护与去浮毛护理",
            "布偶猫洗护",
        ),
        (
            "mem_18",
            "董清秋",
            "gold",
            "active",
            "emp_gu",
            74,
            "金卡会员；久坐办公族，专注脊柱灵活度与普拉提呼吸训练",
            "脊柱灵活",
        ),
        (
            "mem_19",
            "姚静姝",
            "gold",
            "active",
            "emp_su",
            115,
            "金卡会员；敏感肌角质偏薄，只做无创低温导入与舒缓修护",
            "敏感肌无创",
        ),
        (
            "mem_20",
            "严诗涵",
            "gold",
            "active",
            "emp_lu",
            160,
            "金卡会员；备婚阶段，预约定制礼服与珍珠耳饰试戴咨询",
            "备婚穿搭",
        ),
        (
            "mem_21",
            "彭子衿",
            "gold",
            "active",
            "emp_chen",
            68,
            "金卡会员；常参加周末花艺与香氛手作沙龙",
            "手作沙龙",
        ),
        (
            "mem_22",
            "袁漫妮",
            "gold",
            "paused",
            "emp_han",
            50,
            "金卡会员；孕早期按医嘱暂缓器械课程，已办理会籍冻结",
            "孕期暂停",
        ),
        // 6 Silver (1 archived)
        (
            "mem_23",
            "方小满",
            "silver",
            "active",
            "emp_xu",
            150,
            "银卡新会员；首单体验美容护肤后转化，关注基础补水套餐",
            "新客转化",
        ),
        (
            "mem_24",
            "曹安琪",
            "silver",
            "active",
            "emp_gu",
            112,
            "银卡会员；周末普拉提入门团课，希望改善圆肩驼背",
            "体态入门",
        ),
        (
            "mem_25",
            "丁悦然",
            "silver",
            "active",
            "emp_shen",
            98,
            "银卡会员；雪纳瑞「豆丁」定期修毛与耳道清洁",
            "雪纳瑞洗护",
        ),
        (
            "mem_26",
            "邓可欣",
            "silver",
            "active",
            "emp_chen",
            135,
            "银卡会员；知识学院在线课程与线下讲座常客",
            "知识讲座",
        ),
        (
            "mem_27",
            "钟舒雅",
            "silver",
            "active",
            "emp_han",
            104,
            "银卡会员；朋友闺蜜券体验后入会，对春季芳疗沙龙感兴趣",
            "闺蜜转介绍",
        ),
        (
            "mem_28",
            "魏青瓷",
            "silver",
            "archived",
            "emp_han",
            -15,
            "已迁居外地并完成退会结算归档，保留历史服务记录",
            "迁居归档",
        ),
    ];
    for (idx, (id, name, tier, status, owner, exp_days, notes, tag)) in members.iter().enumerate() {
        let exp_str = iso_date_offset(now, *exp_days);
        let exp_ms = day_hour_ms(now, *exp_days, 23, 59);
        let mut custom = json!({
            "segmentTag": tag,
            "source": if idx % 3 == 0 { "member_referral" } else { "flagship_walkin" },
        });
        if *exp_days > 0 && *exp_days <= 14 {
            custom["expiresInDays"] = json!(exp_days);
            custom["expiresAt"] = json!(exp_ms);
        }
        insert_member(
            tx,
            id,
            None,
            name,
            &format!("1391008{:04}", idx + 1),
            &format!("member{:02}@vivian.demo", idx + 1),
            tier,
            status,
            Some(owner),
            Some(&exp_str),
            notes,
            &custom,
            now - (28 - idx as i64) * 86_400_000,
        )?;
    }

    // 4. 24 appointments: 8 past 14d completed, 6 today scheduled (including a 4/4 full Pilates class!),
    //    8 next 7d scheduled, 2 cancelled.
    let past_appts = [
        (
            "appt_past_01",
            "svc_beauty",
            "mem_01",
            "emp_su",
            -13,
            10,
            60,
            1,
            "敏感肌低温神经酰胺修护完成",
        ),
        (
            "appt_past_02",
            "svc_pilates",
            "mem_02",
            "emp_zhou",
            -11,
            14,
            50,
            4,
            "产后核心稳定性私教评估完成",
        ),
        (
            "appt_past_03",
            "svc_styling",
            "mem_03",
            "emp_lu",
            -9,
            15,
            75,
            1,
            "慈善晚宴珍珠胸针搭配确认",
        ),
        (
            "appt_past_04",
            "svc_pet",
            "mem_11",
            "emp_shen",
            -8,
            11,
            60,
            1,
            "比熊双宠洗护+耳道护理完成",
        ),
        (
            "appt_past_05",
            "svc_academy",
            "mem_13",
            "emp_chen",
            -6,
            19,
            90,
            12,
            "春季私享美学讲座签到完成",
        ),
        (
            "appt_past_06",
            "svc_aroma",
            "mem_05",
            "emp_xu",
            -5,
            16,
            75,
            6,
            "无柑橘定制花香调香体验完成",
        ),
        (
            "appt_past_07",
            "svc_beauty",
            "mem_04",
            "emp_su",
            -3,
            11,
            60,
            1,
            "屏障舒缓护理，续费意向沟通中",
        ),
        (
            "appt_past_08",
            "svc_pilates",
            "mem_06",
            "emp_gu",
            -2,
            10,
            50,
            4,
            "核心床进阶脊柱延展完成",
        ),
    ];
    for (id, svc, mem, coach, d, h, mins, cap, notes) in past_appts {
        let s = day_hour_ms(now, d, h, 0);
        insert_appointment(
            tx,
            id,
            svc,
            mem,
            coach,
            s,
            s + mins * 60_000,
            cap,
            1,
            "completed",
            notes,
            None,
            &actor.user_id,
            s - 86_400_000,
        )?;
    }

    // 6 today scheduled: 4/4 FULL Pilates class at 10:00 with emp_zhou + 2 other today appointments.
    let pil_10_start = day_hour_ms(now, 0, 10, 0);
    let pil_10_end = pil_10_start + 50 * 60_000;
    for (idx, mem_id) in ["mem_02", "mem_06", "mem_09", "mem_14"].iter().enumerate() {
        insert_appointment(
            tx,
            &format!("appt_today_pil_{}", idx + 1),
            "svc_pilates",
            mem_id,
            "emp_zhou",
            pil_10_start,
            pil_10_end,
            4,
            1,
            "scheduled",
            "今日 10:00 核心床小班（4/4 满班）",
            None,
            &actor.user_id,
            now - 3 * 86_400_000,
        )?;
    }
    let today_beauty_s = day_hour_ms(now, 0, 14, 0);
    insert_appointment(
        tx,
        "appt_today_05",
        "svc_beauty",
        "mem_01",
        "emp_su",
        today_beauty_s,
        today_beauty_s + 60 * 60_000,
        1,
        1,
        "scheduled",
        "黑卡敏感肌冰导修护（避开酒精/酸类）",
        None,
        &actor.user_id,
        now - 2 * 86_400_000,
    )?;
    let today_pet_s = day_hour_ms(now, 0, 15, 30);
    insert_appointment(
        tx,
        "appt_today_06",
        "svc_pet",
        "mem_17",
        "emp_shen",
        today_pet_s,
        today_pet_s + 60 * 60_000,
        1,
        1,
        "scheduled",
        "布偶猫低应激洗护（静音烘干）",
        None,
        &actor.user_id,
        now - 86_400_000,
    )?;

    // 8 next 7d scheduled (including `appt_scn_resched` targeted by seeded pending CSCAP cancel approval!)
    let future_appts = [
        (
            "appt_fut_01",
            "svc_aroma",
            "mem_04",
            "emp_xu",
            1,
            14,
            75,
            6,
            "春季芳疗沙龙黑卡品鉴预留",
        ),
        (
            "appt_fut_02",
            "svc_styling",
            "mem_10",
            "emp_lu",
            1,
            16,
            75,
            1,
            "晚宴礼服与珠宝搭配一对一",
        ),
        (
            "appt_fut_03",
            "svc_pilates",
            "mem_07",
            "emp_zhou",
            2,
            10,
            50,
            4,
            "产后核心评估与呼吸训练",
        ),
        (
            "appt_fut_04",
            "svc_beauty",
            "mem_08",
            "emp_su",
            2,
            14,
            60,
            1,
            "换季舒缓补水护理",
        ),
        (
            "appt_fut_05",
            "svc_academy",
            "mem_16",
            "emp_chen",
            3,
            19,
            90,
            12,
            "女性艺术品鉴赏夜场沙龙",
        ),
        (
            "appt_fut_06",
            "svc_pet",
            "mem_25",
            "emp_shen",
            4,
            11,
            60,
            1,
            "雪纳瑞定期修毛与耳道清理",
        ),
        (
            "appt_fut_07",
            "svc_pilates",
            "mem_18",
            "emp_gu",
            5,
            15,
            50,
            4,
            "脊柱灵活度小班课",
        ),
        (
            "appt_scn_resched",
            "svc_styling",
            "mem_20",
            "emp_lu",
            6,
            14,
            75,
            1,
            "会员申请改期至下周，待审批取消原时段",
        ),
    ];
    for (id, svc, mem, coach, d, h, mins, cap, notes) in future_appts {
        let s = day_hour_ms(now, d, h, 0);
        insert_appointment(
            tx,
            id,
            svc,
            mem,
            coach,
            s,
            s + mins * 60_000,
            cap,
            1,
            "scheduled",
            notes,
            None,
            &actor.user_id,
            now - 86_400_000,
        )?;
    }

    // 2 cancelled appointments
    let can1_s = day_hour_ms(now, -1, 16, 0);
    insert_appointment(
        tx,
        "appt_can_01",
        "svc_beauty",
        "mem_19",
        "emp_xu",
        can1_s,
        can1_s + 60 * 60_000,
        1,
        1,
        "cancelled",
        "临时感冒改约下周",
        Some("会员提前 24 小时申请免费改期"),
        &actor.user_id,
        now - 4 * 86_400_000,
    )?;
    let can2_s = day_hour_ms(now, 1, 11, 0);
    insert_appointment(
        tx,
        "appt_can_02",
        "svc_pilates",
        "mem_24",
        "emp_gu",
        can2_s,
        can2_s + 50 * 60_000,
        4,
        1,
        "cancelled",
        "差旅冲突取消并释放候补位",
        Some("行程临时调整"),
        &actor.user_id,
        now - 2 * 86_400_000,
    )?;

    // 5. 16 tasks: 3 urgent expiring VIP renewals, 5 high, 6 normal, 2 completed.
    let tasks = [
        (
            "tsk_01",
            "紧急续费：致电黑卡温南枝确认年度续约礼遇",
            "5 天内到期，需准备冷藏修护礼盒与 1v1 续费方案",
            "open",
            "urgent",
            Some("emp_lin"),
            Some("mem_04"),
            Some(day_hour_ms(now, 1, 18, 0)),
            None,
        ),
        (
            "tsk_02",
            "紧急续费：回访 VIP 叶清欢沟通春季芳疗续约优惠",
            "4 天内到期，提醒已为其剔除柑橘类过敏精油",
            "in_progress",
            "urgent",
            Some("emp_su"),
            Some("mem_05"),
            Some(day_hour_ms(now, 1, 15, 0)),
            None,
        ),
        (
            "tsk_03",
            "紧急续费：跟进 VIP 姜明舒升级黑卡方案",
            "8 天内到期，普拉提高频会员，重点介绍黑卡优先锁课权益",
            "open",
            "urgent",
            Some("emp_su"),
            Some("mem_06"),
            Some(day_hour_ms(now, 2, 18, 0)),
            None,
        ),
        (
            "tsk_04",
            "核查今日 14:00 沈知微护理无酒精套盒备料",
            "玫瑰痤疮敏感肌禁忌，提前预冷医用修护敷料",
            "in_progress",
            "high",
            Some("emp_su"),
            Some("mem_01"),
            Some(day_hour_ms(now, 0, 13, 0)),
            None,
        ),
        (
            "tsk_05",
            "处理今日 10:00 普拉提 4/4 满班候补加场评估",
            "已有 2 位金卡会员询问加开 11:30 场次",
            "open",
            "high",
            Some("emp_zhou"),
            Some("mem_14"),
            Some(day_hour_ms(now, 0, 16, 0)),
            None,
        ),
        (
            "tsk_06",
            "跟进 VIP 唐若琳产后核心复评与续费沟通",
            "12 天内到期，联动周明远总监出具阶段体态报告",
            "open",
            "high",
            Some("emp_han"),
            Some("mem_07"),
            Some(day_hour_ms(now, 3, 18, 0)),
            None,
        ),
        (
            "tsk_07",
            "复核金卡何婉容续费并升级 VIP 预算方案",
            "10 天内到期，对知识学院闭门沙龙兴趣浓厚",
            "open",
            "high",
            Some("emp_han"),
            Some("mem_13"),
            Some(day_hour_ms(now, 3, 17, 0)),
            None,
        ),
        (
            "tsk_08",
            "核验春季香氛沙龙受邀名单过敏禁忌表",
            "发布策划案前须与美容部核对全部 12 位嘉宾成分过敏项",
            "open",
            "high",
            Some("emp_xu"),
            Some("mem_05"),
            Some(day_hour_ms(now, 2, 16, 0)),
            None,
        ),
        (
            "tsk_09",
            "确认布偶猫「棉花」最新年度联苗电子卡归档",
            "今日 15:30 到店洗护前复查疫苗有效期",
            "open",
            "normal",
            Some("emp_shen"),
            Some("mem_17"),
            Some(day_hour_ms(now, 0, 15, 0)),
            None,
        ),
        (
            "tsk_10",
            "准备程以宁晚宴礼服搭配备选珠宝 3 套",
            "明日 16:00 一对一鉴赏使用",
            "open",
            "normal",
            Some("emp_lu"),
            Some("mem_10"),
            Some(day_hour_ms(now, 1, 14, 0)),
            None,
        ),
        (
            "tsk_11",
            "整理本周知识学院女性领导力工作坊讲义",
            "周四晚场 12 席已报满 9 席",
            "in_progress",
            "normal",
            Some("emp_chen"),
            Some("mem_16"),
            Some(day_hour_ms(now, 2, 18, 0)),
            None,
        ),
        (
            "tsk_12",
            "新客方小满首单 7 天护肤体感回访",
            "确认补水护理后无泛红刺激并邀约复购",
            "open",
            "normal",
            Some("emp_xu"),
            Some("mem_23"),
            Some(day_hour_ms(now, 4, 17, 0)),
            None,
        ),
        (
            "tsk_13",
            "核对下月暂停会籍恢复清单（白露宁）",
            "提前 5 天微信提醒返沪首课预约",
            "open",
            "normal",
            Some("emp_han"),
            Some("mem_12"),
            Some(day_hour_ms(now, 6, 12, 0)),
            None,
        ),
        (
            "tsk_14",
            "检查 4 台普拉提核心床弹簧与防滑袜库存",
            "周五高峰前完成例行安全巡检",
            "open",
            "normal",
            Some("emp_zhao"),
            None,
            Some(day_hour_ms(now, 2, 20, 0)),
            None,
        ),
        (
            "tsk_15",
            "完成秦书瑶柯基犬静音烘干偏好建档",
            "已标注在宠物部档案并同步至洗护师",
            "completed",
            "normal",
            Some("emp_shen"),
            Some("mem_02"),
            Some(day_hour_ms(now, -2, 18, 0)),
            Some(day_hour_ms(now, -2, 16, 30)),
        ),
        (
            "tsk_16",
            "更新 2027 Q1 敏感肌应急处置冷敷包备品",
            "冷藏生理盐水与医用敷料已补充至 20 份",
            "completed",
            "high",
            Some("emp_su"),
            None,
            Some(day_hour_ms(now, -1, 18, 0)),
            Some(day_hour_ms(now, -1, 15, 0)),
        ),
    ];
    for (idx, (id, title, desc, status, prio, assignee, mem, due, done)) in tasks.iter().enumerate()
    {
        insert_task(
            tx,
            id,
            title,
            desc,
            status,
            prio,
            *assignee,
            *mem,
            *due,
            *done,
            &actor.user_id,
            now - (16 - idx as i64) * 3_600_000,
        )?;
    }

    // 6. 10 dynamic `member_intake` records (`app_records` + `business_field_index`).
    let intakes = [
        (
            "int_01",
            "mem_01",
            "敏感肌屏障修护与抗初老",
            "玫瑰痤疮史；严禁酒精、高浓度果酸、视黄醇及热喷",
        ),
        (
            "int_02",
            "mem_02",
            "产后核心修复与骨盆稳定",
            "无明确护肤过敏；剖腹产 10 个月，避免高冲击跳跃",
        ),
        (
            "int_03",
            "mem_03",
            "晚宴高级珠宝与礼服形象管理",
            "镍金属耳针轻度过敏，仅佩戴 18K 金或铂金材质",
        ),
        (
            "int_04",
            "mem_04",
            "重度敏感肌舒缓维稳",
            "香精、水杨酸与薄荷醇过敏，仅接受低温生理盐水与神经酰胺",
        ),
        (
            "int_05",
            "mem_05",
            "春季精油芳疗助眠与面部紧致",
            "对柑橘类（佛手柑/甜橙）光敏精油过敏，偏好真实薰衣草",
        ),
        (
            "int_06",
            "mem_06",
            "普拉提核心塑形与体态改善",
            "左膝旧伤，避免过度跪姿承重；无药物过敏",
        ),
        (
            "int_07",
            "mem_07",
            "产后腹直肌闭合与肩颈减压",
            "哺乳期慎用含维 A 醇护肤品及强渗透精油",
        ),
        (
            "int_08",
            "mem_08",
            "换季泛红修护与水油平衡",
            "海藻提取物轻度致痘，换季期禁用磨砂去角质",
        ),
        (
            "int_09",
            "mem_13",
            "女性审美成长与跨界社交沙龙",
            "对坚果类茶歇过敏，沙龙点心需标注无坚果",
        ),
        (
            "int_10",
            "mem_19",
            "角质薄弱修护与温和提亮",
            "对含尼泊金酯防腐剂面膜刺痛，需提前耳后皮试",
        ),
    ];
    for (idx, (rid, mid, goal, allergies)) in intakes.iter().enumerate() {
        insert_intake_record(
            tx,
            rid,
            mid,
            goal,
            allergies,
            &actor.user_id,
            now - (10 - idx as i64) * 3_600_000,
        )?;
    }

    // 7. 2 declarative business rules (1 enabled VIP intake rule, 1 disabled draft rule ready for `rule.enable`).
    insert_rule(
        tx,
        "rule_scn_vip_intake",
        "敏感肌建档自动创建护理师复核任务",
        "record.created",
        &["goal"],
        &json!({ "kind": "predicate", "field": "goal", "op": "eq", "value": "敏感肌屏障修护与抗初老" }),
        "task.create",
        &json!({
            "title": "敏感肌新档复核：{{record.goal}}",
            "description": "请美容顾问核验会员建档过敏项并准备低温修护方案",
            "priority": "high",
            "assigneeEmployeeId": "emp_su"
        }),
        true,
        &actor.user_id,
        now - 5 * 86_400_000,
    )?;
    insert_rule(
        tx,
        "rule_scn_postpartum_draft",
        "产后修复建档自动指派普拉提评估（待审批启用）",
        "record.created",
        &["goal"],
        &json!({ "kind": "predicate", "field": "goal", "op": "eq", "value": "产后核心修复与骨盆稳定" }),
        "task.create",
        &json!({
            "title": "安排产后核心评估：{{record.goal}}",
            "priority": "high",
            "assigneeEmployeeId": "emp_zhou"
        }),
        false,
        &actor.user_id,
        now - 2 * 86_400_000,
    )?;

    // 8. 7 Knowledge Base documents (FTS5-indexed!).
    ensure_kb_space_and_folders(tx, &actor.user_id, now)?;
    for doc in flagship_kb_docs() {
        seed_kb_doc(tx, &doc, &actor.user_id, now)?;
    }

    // 9. 3 Saved Analytics Artifacts (`art_scn_tier_pie`, `art_scn_service_revenue_bar`, `art_scn_schedule_table`).
    insert_analytics_artifact(
        tx,
        "art_scn_tier_pie",
        "在籍会员等级结构分布",
        "按黑卡 / VIP / 金卡 / 银卡统计当前有效会员占比",
        "pie",
        SQL_TIER_PIE,
        &["business_members"],
        &actor.user_id,
        now,
    )?;
    insert_analytics_artifact(
        tx,
        "art_scn_service_revenue_bar",
        "核心服务项目预约量与营收排名",
        "统计已排期与已完成预约的各服务项目营收贡献（元）",
        "bar",
        SQL_SERVICE_REVENUE_BAR,
        &["business_appointments", "business_services"],
        &actor.user_id,
        now,
    )?;
    insert_analytics_artifact(
        tx,
        "art_scn_schedule_table",
        "在职教练与顾问当前排班负载明细",
        "统计每位在职员工已排期节数与服务席位数",
        "table",
        SQL_SCHEDULE_TABLE,
        &["business_employees", "business_appointments"],
        &actor.user_id,
        now,
    )?;

    // 10. 18 realistic sanitized `business_audit_log` entries (written before approvals).
    let audit_entries = [
        (
            "template.install",
            "R2",
            "template",
            "vivian_club",
            "安装 Vivian Club 标准业务模板（6 部门 × 5 服务）",
        ),
        (
            "service.create",
            "R1",
            "service",
            "svc_aroma",
            "新增特色服务：春季精油芳疗沙龙（¥499 / 75 分钟）",
        ),
        (
            "employee.create",
            "R1",
            "employee",
            "emp_lin",
            "创建运营经理林婉清档案",
        ),
        (
            "employee.create",
            "R1",
            "employee",
            "emp_su",
            "创建首席美容顾问苏晴档案",
        ),
        (
            "employee.create",
            "R1",
            "employee",
            "emp_zhou",
            "创建普拉提康复总监周明远档案",
        ),
        (
            "member.create",
            "R1",
            "member",
            "mem_01",
            "建档黑卡会员沈知微（已标注敏感肌禁忌）",
        ),
        (
            "member.create",
            "R1",
            "member",
            "mem_04",
            "建档黑卡会员温南枝（14 天内到期续费重点关注）",
        ),
        (
            "member.create",
            "R1",
            "member",
            "mem_05",
            "建档 VIP 会员叶清欢（已标注柑橘精油过敏）",
        ),
        (
            "record.create",
            "R1",
            "member_intake",
            "int_01",
            "录入沈知微健康建档问卷并同步索引",
        ),
        (
            "record.create",
            "R1",
            "member_intake",
            "int_04",
            "录入温南枝敏感肌禁忌档案",
        ),
        (
            "appointment.book",
            "R1",
            "appointment",
            "appt_today_pil_1",
            "预约今日 10:00 核心床小班（席位 1/4）",
        ),
        (
            "appointment.book",
            "R1",
            "appointment",
            "appt_today_pil_2",
            "预约今日 10:00 核心床小班（席位 2/4）",
        ),
        (
            "appointment.book",
            "R1",
            "appointment",
            "appt_today_pil_3",
            "预约今日 10:00 核心床小班（席位 3/4）",
        ),
        (
            "appointment.book",
            "R1",
            "appointment",
            "appt_today_pil_4",
            "预约今日 10:00 核心床小班（席位 4/4 满班）",
        ),
        (
            "appointment.book",
            "R1",
            "appointment",
            "appt_today_05",
            "预约今日 14:00 黑卡敏感肌冰导修护",
        ),
        (
            "task.create",
            "R1",
            "task",
            "tsk_01",
            "创建紧急续费跟进任务：黑卡温南枝",
        ),
        (
            "task.complete",
            "R1",
            "task",
            "tsk_16",
            "完成 2027 Q1 敏感肌应急冷敷备品补充",
        ),
        (
            "rule.create",
            "R1",
            "business_rule",
            "rule_scn_vip_intake",
            "创建敏感肌建档自动复核任务规则",
        ),
    ];
    for (idx, (cmd, tier, tk, tid, summary)) in audit_entries.iter().enumerate() {
        write_audit_log(
            tx,
            cmd,
            tier,
            actor,
            "scenario",
            None,
            None,
            tk,
            tid,
            summary,
            &json!({ "targetId": tid, "seeded": true }),
            "executed",
            now - (20 - idx as i64) * 60_000,
        )?;
    }

    // 11. 2 Valid Pending CSCAP Approvals created AFTER all entities so `base_state_hash` is 100% live!
    seed_pending_approval(
        tx,
        actor,
        "vivian_flagship_day",
        "member.batch_assign",
        &json!({
            "memberIds": ["mem_04", "mem_05", "mem_06"],
            "ownerEmployeeId": "emp_lin"
        }),
        now,
    )?;
    seed_pending_approval(
        tx,
        actor,
        "vivian_flagship_day",
        "appointment.cancel",
        &json!({
            "appointmentId": "appt_scn_resched",
            "reason": "会员备婚行程顺延至下周，释放本周六下午珠宝顾问时段"
        }),
        now,
    )?;

    Ok(())
}

// ============================================================================
// Pack 2: vivian_renewal_sprint
// ============================================================================

fn seed_renewal_sprint(
    tx: &Transaction<'_>,
    actor: &VerifiedActor,
    now: i64,
) -> BusinessResult<()> {
    projections::ensure_business_space(tx, BUSINESS_WORKSPACE_SPACE_ID, &actor.user_id, now)?;

    let employees = [
        EmpSeed {
            id: "emp_lin",
            account_id: Some(actor.user_id.as_str()),
            name: "林婉清",
            role: "manager",
            team_id: "team_ops",
            phone: "13800201001",
            email: "wanqing.lin@vivian.club",
        },
        EmpSeed {
            id: "emp_su",
            account_id: None,
            name: "苏晴",
            role: "consultant",
            team_id: "team_beauty",
            phone: "13800201002",
            email: "qing.su@vivian.club",
        },
        EmpSeed {
            id: "emp_han",
            account_id: None,
            name: "韩若溪",
            role: "consultant",
            team_id: "team_ops",
            phone: "13800201003",
            email: "ruoxi.han@vivian.club",
        },
        EmpSeed {
            id: "emp_zhou",
            account_id: None,
            name: "周明远",
            role: "coach",
            team_id: "team_pilates",
            phone: "13800201004",
            email: "mingyuan.zhou@vivian.club",
        },
        EmpSeed {
            id: "emp_lu",
            account_id: None,
            name: "陆星辰",
            role: "stylist",
            team_id: "team_styling",
            phone: "13800201005",
            email: "xingchen.lu@vivian.club",
        },
        EmpSeed {
            id: "emp_zhao",
            account_id: None,
            name: "赵一鸣",
            role: "ops",
            team_id: "team_ops",
            phone: "13800201006",
            email: "yiming.zhao@vivian.club",
        },
    ];
    for (i, e) in employees.iter().enumerate() {
        insert_employee(tx, e, now - (20 - i as i64) * 86_400_000)?;
    }

    // 16 members: 10 expiring in 3-10 days concentrated on overloaded consultant `emp_su`!
    let members = [
        (
            "mem_ren_01",
            "温南枝",
            "black",
            "active",
            "emp_su",
            3,
            "3 天后到期！黑卡高价值续费，敏感肌重点维护",
        ),
        (
            "mem_ren_02",
            "叶清欢",
            "vip",
            "active",
            "emp_su",
            4,
            "4 天后到期！意向升级黑卡，需主管确认礼遇",
        ),
        (
            "mem_ren_03",
            "姜明舒",
            "vip",
            "active",
            "emp_su",
            5,
            "5 天后到期！普拉提与美容双频会员",
        ),
        (
            "mem_ren_04",
            "唐若琳",
            "vip",
            "active",
            "emp_su",
            6,
            "6 天后到期！询问季度分期与转卡政策",
        ),
        (
            "mem_ren_05",
            "何婉容",
            "gold",
            "active",
            "emp_su",
            7,
            "7 天后到期！关注升级 VIP 权益阶梯",
        ),
        (
            "mem_ren_06",
            "许嘉宁",
            "vip",
            "active",
            "emp_su",
            7,
            "7 天后到期！换季敏感肌护理刚需",
        ),
        (
            "mem_ren_07",
            "宋知意",
            "gold",
            "active",
            "emp_su",
            8,
            "8 天后到期！普拉提年卡续约意向高",
        ),
        (
            "mem_ren_08",
            "程以宁",
            "vip",
            "active",
            "emp_su",
            9,
            "9 天后到期！关注私人穿搭季度礼券",
        ),
        (
            "mem_ren_09",
            "傅浅浅",
            "gold",
            "active",
            "emp_su",
            9,
            "9 天后到期！携宠洗护需求稳定",
        ),
        (
            "mem_ren_10",
            "严诗涵",
            "gold",
            "active",
            "emp_su",
            10,
            "10 天后到期！备婚周期即将结束，需跟进续约",
        ),
        (
            "mem_ren_11",
            "沈知微",
            "black",
            "active",
            "emp_lin",
            160,
            "黑卡长期会员，已完成年度续费",
        ),
        (
            "mem_ren_12",
            "秦书瑶",
            "black",
            "active",
            "emp_lin",
            140,
            "黑卡会员，服务满意度 5/5",
        ),
        (
            "mem_ren_13",
            "孟初夏",
            "gold",
            "active",
            "emp_han",
            110,
            "金卡会员，普拉提月均到店 6 次",
        ),
        (
            "mem_ren_14",
            "夏云溪",
            "silver",
            "active",
            "emp_han",
            95,
            "银卡会员，护肤体验转化",
        ),
        (
            "mem_ren_15",
            "方小满",
            "silver",
            "active",
            "emp_han",
            125,
            "银卡会员，潜力升金卡客户",
        ),
        (
            "mem_ren_16",
            "魏青瓷",
            "silver",
            "paused",
            "emp_han",
            -10,
            "已过期迁居外地并结清余额，待审批归档",
        ),
    ];
    for (i, (id, name, tier, status, owner, exp_days, notes)) in members.iter().enumerate() {
        let exp_str = iso_date_offset(now, *exp_days);
        let exp_ms = day_hour_ms(now, *exp_days, 23, 59);
        let mut custom = json!({ "renewalSprint": true });
        if *exp_days > 0 && *exp_days <= 10 {
            custom["expiresInDays"] = json!(exp_days);
            custom["expiresAt"] = json!(exp_ms);
        }
        insert_member(
            tx,
            id,
            None,
            name,
            &format!("1392008{:04}", i + 1),
            &format!("ren{:02}@vivian.demo", i + 1),
            tier,
            status,
            Some(owner),
            Some(&exp_str),
            notes,
            &custom,
            now - (18 - i as i64) * 86_400_000,
        )?;
    }

    // 10 appointments
    for i in 0..10_i64 {
        let day_off = if i < 4 { -(i + 1) } else { i - 3 };
        let start = day_hour_ms(now, day_off, 10 + (i % 5) as u32, 0);
        let (svc, coach, mins, cap) = match i % 3 {
            0 => ("svc_beauty", "emp_su", 60, 1),
            1 => ("svc_pilates", "emp_zhou", 50, 4),
            _ => ("svc_styling", "emp_lu", 75, 1),
        };
        let status = if day_off < 0 {
            "completed"
        } else {
            "scheduled"
        };
        insert_appointment(
            tx,
            &format!("appt_ren_{:02}", i + 1),
            svc,
            &format!("mem_ren_{:02}", (i % 10) + 1),
            coach,
            start,
            start + mins * 60_000,
            cap,
            1,
            status,
            "续费期体验回访预约",
            None,
            &actor.user_id,
            now - 2 * 86_400_000,
        )?;
    }

    // 10 urgent renewal tasks
    for i in 1..=10_i64 {
        let mid = format!("mem_ren_{i:02}");
        insert_task(
            tx,
            &format!("tsk_ren_{i:02}"),
            &format!(
                "续费冲刺 T-{}: 跟进 {} 续约礼遇确认",
                i + 2,
                members[(i - 1) as usize].1
            ),
            "苏晴当前到期名单超载，请核对续约折扣、敏感肌礼盒或转派主管协办",
            if i <= 2 { "in_progress" } else { "open" },
            if i <= 5 { "urgent" } else { "high" },
            Some("emp_su"),
            Some(&mid),
            Some(day_hour_ms(now, i.min(5), 18, 0)),
            None,
            &actor.user_id,
            now - (12 - i) * 3_600_000,
        )?;
    }

    // 4 intake records + 2 rules (1 enabled, 1 disabled for `rule.enable` CSCAP approval)
    for (idx, (rid, mid, goal, alg)) in [
        (
            "int_ren_01",
            "mem_ren_01",
            "重度敏感肌维稳与黑卡续约",
            "酒精与酸类过敏",
        ),
        (
            "int_ren_02",
            "mem_ren_02",
            "VIP 升级黑卡年度规划",
            "柑橘类精油光敏",
        ),
        (
            "int_ren_03",
            "mem_ren_03",
            "普拉提核心续课与体态维持",
            "左膝避免跪姿",
        ),
        (
            "int_ren_04",
            "mem_ren_06",
            "换季敏感肌修护续约",
            "海藻提取物致痘",
        ),
    ]
    .iter()
    .enumerate()
    {
        insert_intake_record(
            tx,
            rid,
            mid,
            goal,
            alg,
            &actor.user_id,
            now - (5 - idx as i64) * 3_600_000,
        )?;
    }

    insert_rule(
        tx,
        "rule_ren_enabled",
        "VIP 升级建档提醒运营经理",
        "record.created",
        &["goal"],
        &json!({ "kind": "predicate", "field": "goal", "op": "eq", "value": "VIP 升级黑卡年度规划" }),
        "task.create",
        &json!({ "title": "升级黑卡复核：{{record.goal}}", "priority": "urgent", "assigneeEmployeeId": "emp_lin" }),
        true,
        &actor.user_id,
        now - 3 * 86_400_000,
    )?;
    insert_rule(
        tx,
        "rule_ren_draft",
        "敏感肌建档自动派发续费回访任务（待启用）",
        "record.updated",
        &["goal"],
        &json!({ "kind": "predicate", "field": "goal", "op": "eq", "value": "重度敏感肌维稳与黑卡续约" }),
        "task.create",
        &json!({ "title": "敏感肌续费关怀：{{record.goal}}", "priority": "urgent", "assigneeEmployeeId": "emp_lin" }),
        false,
        &actor.user_id,
        now - 86_400_000,
    )?;

    // 4 KB docs: 续费话术、权益升级阶梯、退费红线、过敏禁忌
    ensure_kb_space_and_folders(tx, &actor.user_id, now)?;
    let base_docs = flagship_kb_docs();
    // Reuse renewal_policy, membership_handbook, skincare_sop + dedicated renewal script doc
    seed_kb_doc(tx, &base_docs[4], &actor.user_id, now)?;
    seed_kb_doc(tx, &base_docs[0], &actor.user_id, now)?;
    seed_kb_doc(tx, &base_docs[3], &actor.user_id, now)?;
    seed_kb_doc(
        tx,
        &KbDocSeed {
            doc_id: "doc_scn_renewal_scripts",
            folder_id: "fld_scn_sop",
            title: "季度续费冲刺沟通话术与防流失指南",
            rel_path: "sop/季度续费冲刺沟通话术与防流失指南.md",
            visibility_scope: "staff_published",
            published: true,
            tags: &["续费话术", "防流失", "冲刺"],
            markdown: r#"# 季度续费冲刺沟通话术与防流失指南

## 1. 顾问负载红线与分派标准
- 单名顾问同时跟进 10 天内到期会员超过 **6 位** 时，视为超载，应立即通过 `member.batch_assign` 将高价值黑卡/VIP 客户分流至运营经理林婉清或韩若溪协同跟进。

## 2. 分层续费开场话术
- **黑卡/VIP 高频客**：先复盘过去 12 个月的专属护理与体态提升成果，再说明连续在籍赠礼与优先锁课权。
- **犹豫转卡或观望客**：主动提供 30 天会籍暂停选项或小额体验加项，避免直接施压导致流失。
"#,
        },
        &actor.user_id,
        now,
    )?;

    // 2 Saved Analytics Artifacts
    insert_analytics_artifact(
        tx,
        "art_scn_tier_pie",
        "续费冲刺期会员等级分布",
        "观察黑卡、VIP 与金卡的续费盘结构",
        "pie",
        SQL_TIER_PIE,
        &["business_members"],
        &actor.user_id,
        now,
    )?;
    insert_analytics_artifact(
        tx,
        "art_scn_renewal_owner_bar",
        "各顾问名下有效会员负载对比",
        "快速识别苏晴超载状态以便均衡分派",
        "bar",
        "SELECT e.name AS advisor_name, COUNT(m.member_id) AS member_count
FROM business_employees e
LEFT JOIN business_members m ON m.owner_employee_id = e.employee_id AND m.status = 'active'
WHERE e.status = 'active'
GROUP BY e.employee_id, e.name
ORDER BY member_count DESC",
        &["business_employees", "business_members"],
        &actor.user_id,
        now,
    )?;

    // 3 Valid Pending CSCAP Approvals targeting distinct objects!
    seed_pending_approval(
        tx,
        actor,
        "vivian_renewal_sprint",
        "member.batch_assign",
        &json!({
            "memberIds": ["mem_ren_01", "mem_ren_02", "mem_ren_03"],
            "ownerEmployeeId": "emp_lin"
        }),
        now,
    )?;
    seed_pending_approval(
        tx,
        actor,
        "vivian_renewal_sprint",
        "member.archive",
        &json!({
            "memberId": "mem_ren_16",
            "reason": "会员已迁居外地且退会结算完毕，申请无损归档"
        }),
        now,
    )?;
    seed_pending_approval(
        tx,
        actor,
        "vivian_renewal_sprint",
        "rule.enable",
        &json!({
            "ruleId": "rule_ren_draft"
        }),
        now,
    )?;

    Ok(())
}

// ============================================================================
// Pack 3: vivian_pilates_peak
// ============================================================================

fn seed_pilates_peak(tx: &Transaction<'_>, actor: &VerifiedActor, now: i64) -> BusinessResult<()> {
    projections::ensure_business_space(tx, BUSINESS_WORKSPACE_SPACE_ID, &actor.user_id, now)?;

    // 8 employees: 4 pilates coaches + 4 ops/support
    let employees = [
        EmpSeed {
            id: "emp_lin",
            account_id: Some(actor.user_id.as_str()),
            name: "林婉清",
            role: "manager",
            team_id: "team_ops",
            phone: "13800301001",
            email: "wanqing.lin@vivian.club",
        },
        EmpSeed {
            id: "emp_zhou",
            account_id: None,
            name: "周明远",
            role: "coach",
            team_id: "team_pilates",
            phone: "13800301002",
            email: "mingyuan.zhou@vivian.club",
        },
        EmpSeed {
            id: "emp_gu",
            account_id: None,
            name: "顾嘉禾",
            role: "coach",
            team_id: "team_pilates",
            phone: "13800301003",
            email: "jiahe.gu@vivian.club",
        },
        EmpSeed {
            id: "emp_xiao",
            account_id: None,
            name: "萧然",
            role: "coach",
            team_id: "team_pilates",
            phone: "13800301004",
            email: "ran.xiao@vivian.club",
        },
        EmpSeed {
            id: "emp_pei",
            account_id: None,
            name: "裴清欢",
            role: "coach",
            team_id: "team_pilates",
            phone: "13800301005",
            email: "qinghuan.pei@vivian.club",
        },
        EmpSeed {
            id: "emp_zhao",
            account_id: None,
            name: "赵一鸣",
            role: "ops",
            team_id: "team_ops",
            phone: "13800301006",
            email: "yiming.zhao@vivian.club",
        },
        EmpSeed {
            id: "emp_han",
            account_id: None,
            name: "韩若溪",
            role: "consultant",
            team_id: "team_ops",
            phone: "13800301007",
            email: "ruoxi.han@vivian.club",
        },
        EmpSeed {
            id: "emp_su",
            account_id: None,
            name: "苏晴",
            role: "consultant",
            team_id: "team_beauty",
            phone: "13800301008",
            email: "qing.su@vivian.club",
        },
    ];
    for (i, e) in employees.iter().enumerate() {
        insert_employee(tx, e, now - (25 - i as i64) * 86_400_000)?;
    }

    // 24 active pilates/club members
    let names = [
        "沈知微",
        "秦书瑶",
        "江映月",
        "温南枝",
        "叶清欢",
        "姜明舒",
        "唐若琳",
        "许嘉宁",
        "宋知意",
        "程以宁",
        "傅浅浅",
        "白露宁",
        "何婉容",
        "孟初夏",
        "夏云溪",
        "梁思语",
        "谢语嫣",
        "董清秋",
        "姚静姝",
        "严诗涵",
        "彭子衿",
        "袁漫妮",
        "方小满",
        "曹安琪",
    ];
    let coaches = ["emp_zhou", "emp_gu", "emp_xiao", "emp_pei"];
    for (i, name) in names.iter().enumerate() {
        let tier = match i {
            0..=3 => "black",
            4..=10 => "vip",
            11..=18 => "gold",
            _ => "silver",
        };
        let exp_str = iso_date_offset(now, 45 + (i as i64) * 5);
        insert_member(
            tx,
            &format!("mem_pil_{:02}", i + 1),
            None,
            name,
            &format!("1393008{:04}", i + 1),
            &format!("pil{:02}@vivian.demo", i + 1),
            tier,
            "active",
            Some(coaches[i % coaches.len()]),
            Some(&exp_str),
            if i % 4 == 0 {
                "周末核心床固定学员；关注脊柱稳定与核心塑形"
            } else {
                "产后恢复及肩颈打开课程常客"
            },
            &json!({ "preferredCoach": coaches[i % coaches.len()] }),
            now - (24 - i as i64) * 86_400_000,
        )?;
    }

    // 32 appointments tightly packed today & tomorrow (including 6 full 4/4 classes + 8 private/overflow slots = 32!)
    // Group slots: 6 full classes * 4 members = 24 appointments
    let full_slots: [(&str, i64, u32, usize, &str); 6] = [
        (
            "emp_zhou",
            0,
            9,
            0,
            "今日 09:00 产后核心修复团课（4/4 满班）",
        ),
        (
            "emp_zhou",
            0,
            10,
            4,
            "今日 10:00 脊柱核心床进阶（4/4 满班）",
        ),
        ("emp_gu", 0, 14, 8, "今日 14:00 蜜桃臀核心塑形（4/4 满班）"),
        (
            "emp_xiao",
            0,
            16,
            12,
            "今日 16:00 办公室肩颈减压（4/4 满班）",
        ),
        (
            "emp_zhou",
            1,
            10,
            16,
            "明日 10:00 周末黄金核心床（4/4 满班）",
        ),
        (
            "emp_pei",
            1,
            15,
            20,
            "明日 15:00 流动普拉提小班（4/4 满班）",
        ),
    ];
    let mut appt_idx = 0usize;
    for (coach, day_off, hour, mem_offset, note) in full_slots {
        let start = day_hour_ms(now, day_off, hour, 0);
        let end = start + 50 * 60_000;
        for seat in 0..4usize {
            appt_idx += 1;
            let mid = format!("mem_pil_{:02}", ((mem_offset + seat) % 24) + 1);
            insert_appointment(
                tx,
                &format!("appt_pil_{appt_idx:02}"),
                "svc_pilates",
                &mid,
                coach,
                start,
                end,
                4,
                1,
                "scheduled",
                note,
                None,
                &actor.user_id,
                now - 2 * 86_400_000,
            )?;
        }
    }
    // 8 additional tightly packed slots across coaches today & tomorrow (total = 32)
    type PeakSlotRow<'a> = (&'a str, &'a str, &'a str, i64, u32, i64, i64, &'a str);
    let extra_slots: [PeakSlotRow<'_>; 8] = [
        (
            "appt_pil_25",
            "svc_pilates",
            "emp_zhou",
            0,
            11,
            50,
            4,
            "今日 11:00 午间加场（1/4 开放候补）",
        ),
        (
            "appt_pil_26",
            "svc_pilates",
            "emp_zhou",
            0,
            15,
            50,
            4,
            "今日 15:00 高阶器械连堂",
        ),
        (
            "appt_pil_27",
            "svc_pilates",
            "emp_gu",
            0,
            16,
            50,
            4,
            "今日 16:00 核心控制",
        ),
        (
            "appt_pil_28",
            "svc_pilates",
            "emp_xiao",
            1,
            11,
            50,
            4,
            "明日 11:00 脊柱延展",
        ),
        (
            "appt_pil_29",
            "svc_pilates",
            "emp_pei",
            0,
            19,
            50,
            4,
            "今晚 19:00 晚间舒缓普拉提",
        ),
        (
            "appt_pil_30",
            "svc_beauty",
            "emp_su",
            0,
            11,
            60,
            1,
            "课后舒缓补水护理",
        ),
        (
            "appt_pil_31",
            "svc_pilates",
            "emp_gu",
            1,
            14,
            50,
            4,
            "明日 14:00 腹横肌激活",
        ),
        (
            "appt_pil_cancel_target",
            "svc_pilates",
            "emp_pei",
            1,
            17,
            50,
            4,
            "学员申请改至下周，待 CSCAP 审批取消",
        ),
    ];
    for (idx, (id, svc, coach, d, h, mins, cap, note)) in extra_slots.iter().enumerate() {
        let start = day_hour_ms(now, *d, *h, 0);
        let mid = format!("mem_pil_{:02}", (idx % 24) + 1);
        insert_appointment(
            tx,
            id,
            svc,
            &mid,
            coach,
            start,
            start + mins * 60_000,
            *cap,
            1,
            "scheduled",
            note,
            None,
            &actor.user_id,
            now - 86_400_000,
        )?;
    }

    // 10 waitlist/schedule tasks
    for i in 1..=10_i64 {
        insert_task(
            tx,
            &format!("tsk_pil_{i:02}"),
            &format!("周末排班协调 #{i}：核实满班候补与核心床弹簧巡检"),
            "周明远教练今日连排 4 节，需确认候补递补及防滑袜补货",
            if i <= 2 { "in_progress" } else { "open" },
            if i <= 3 { "urgent" } else { "high" },
            Some(if i % 2 == 0 { "emp_zhao" } else { "emp_zhou" }),
            Some(&format!("mem_pil_{i:02}")),
            Some(day_hour_ms(now, 0, 18, 0)),
            None,
            &actor.user_id,
            now - (11 - i) * 1_800_000,
        )?;
    }

    // 6 intake records + 1 rule
    for i in 1..=6usize {
        insert_intake_record(
            tx,
            &format!("int_pil_{i:02}"),
            &format!("mem_pil_{i:02}"),
            if i % 2 == 0 {
                "产后核心稳定性评估"
            } else {
                "脊柱侧弯矫正与核心床强化"
            },
            "课前需完成体态评估，无药物过敏",
            &actor.user_id,
            now - (7 - i as i64) * 3_600_000,
        )?;
    }
    insert_rule(
        tx,
        "rule_pil_eval",
        "体态建档后自动排期首次评估任务",
        "record.created",
        &["goal"],
        &json!({ "kind": "predicate", "field": "goal", "op": "eq", "value": "产后核心稳定性评估" }),
        "task.create",
        &json!({ "title": "15 分钟产后核心评估：{{record.goal}}", "priority": "high", "assigneeEmployeeId": "emp_zhou" }),
        true,
        &actor.user_id,
        now - 2 * 86_400_000,
    )?;

    // 5 KB docs
    ensure_kb_space_and_folders(tx, &actor.user_id, now)?;
    let base_docs = flagship_kb_docs();
    seed_kb_doc(tx, &base_docs[1], &actor.user_id, now)?;
    for doc in [
        KbDocSeed {
            doc_id: "doc_scn_postpartum_std",
            folder_id: "fld_scn_pilates",
            title: "产后核心评估与分级训练标准",
            rel_path: "pilates/产后核心评估与分级训练标准.md",
            visibility_scope: "staff_published",
            published: true,
            tags: &["产后修复", "核心评估", "普拉提"],
            markdown: "# 产后核心评估与分级训练标准\n\n## 1. 腹直肌分离分级\n- 分离宽度 > 2 指须先完成呼吸与腹横肌激活私教 4 节，严禁直接参与高阶核心床卷腹团课。\n\n## 2. 盆底肌负荷监测\n- 每次加阻前须由康复总监周明远确认核心代偿情况。",
        },
        KbDocSeed {
            doc_id: "doc_scn_reformer_maint",
            folder_id: "fld_scn_pilates",
            title: "普拉提核心床器械日检与维护清单",
            rel_path: "pilates/普拉提核心床器械日检与维护清单.md",
            visibility_scope: "staff_published",
            published: true,
            tags: &["器械维护", "安全巡检"],
            markdown: "# 普拉提核心床器械日检与维护清单\n\n## 1. 高峰日每 3 节课复检项\n- 检查红/蓝/黄弹簧挂钩磨损与滑轨顺滑度。\n- 使用医用低敏酒精湿巾对肩托、握把及脚踏杆进行消毒并自然风干 3 分钟。",
        },
        KbDocSeed {
            doc_id: "doc_scn_vip_resched",
            folder_id: "fld_scn_pilates",
            title: "VIP 私教改约与候补优先政策",
            rel_path: "pilates/VIP私教改约与候补优先政策.md",
            visibility_scope: "member_published",
            published: true,
            tags: &["私教改约", "VIP优先"],
            markdown: "# VIP 私教改约与候补优先政策\n\n## 1. 候补递补顺序\n- 黑卡与 VIP 会员享有周末满班团课优先候补权，空位释放后 30 分钟内确认锁定。\n- 临时取消需经审批记录原因以释放教练时段。",
        },
        KbDocSeed {
            doc_id: "doc_scn_coach_roster",
            folder_id: "fld_scn_sop",
            title: "高峰日教练排班上限与连堂休息手册",
            rel_path: "sop/高峰日教练排班上限与连堂休息手册.md",
            visibility_scope: "staff_published",
            published: true,
            tags: &["教练排班", "防疲劳"],
            markdown: "# 高峰日教练排班上限与连堂休息手册\n\n## 1. 教练负荷红线\n- 单名教练单日最多连续排课 3 节，其后须保留至少 60 分钟体能恢复与器械复检间隙。\n- 超过每日 5 节时，排班专员赵一鸣应启动跨教练调配或取消低紧急度重复预约。",
        },
    ] {
        seed_kb_doc(tx, &doc, &actor.user_id, now)?;
    }

    // 2 Saved Analytics Artifacts
    insert_analytics_artifact(
        tx,
        "art_scn_schedule_table",
        "周末高峰日教练排班负载排行",
        "实时统计 4 位普拉提教练的排课节数与满座情况",
        "table",
        SQL_SCHEDULE_TABLE,
        &["business_employees", "business_appointments"],
        &actor.user_id,
        now,
    )?;
    insert_analytics_artifact(
        tx,
        "art_scn_service_revenue_bar",
        "高峰日服务项目预约人次与营收",
        "展示普拉提核心课与配套项目的营收对比",
        "bar",
        SQL_SERVICE_REVENUE_BAR,
        &["business_appointments", "business_services"],
        &actor.user_id,
        now,
    )?;

    // 1 Pending `appointment.cancel` CSCAP Approval
    seed_pending_approval(
        tx,
        actor,
        "vivian_pilates_peak",
        "appointment.cancel",
        &json!({
            "appointmentId": "appt_pil_cancel_target",
            "reason": "会员行程变更取消明日 17:00 场次，释放席位给候补队列"
        }),
        now,
    )?;

    Ok(())
}

// ============================================================================
// Pack 4: vivian_analytics_density (300 members, 640 appointments, 120 tasks, 80 intakes, 10 KB, 4 artifacts)
// ============================================================================

fn seed_analytics_density(
    tx: &Transaction<'_>,
    actor: &VerifiedActor,
    now: i64,
) -> BusinessResult<()> {
    projections::ensure_business_space(tx, BUSINESS_WORKSPACE_SPACE_ID, &actor.user_id, now)?;

    insert_custom_service(
        tx,
        "svc_aroma",
        "春季精油芳疗沙龙",
        "Spring Botanical Aroma Salon",
        "beauty",
        "法式植物精油定制调香与肩颈面部舒缓芳疗",
        75,
        6,
        49900,
        now - 120 * 86_400_000,
    )?;

    // 20 deterministic employees
    let emp_roles = [
        ("manager", "team_ops"),
        ("consultant", "team_beauty"),
        ("consultant", "team_beauty"),
        ("coach", "team_pilates"),
        ("coach", "team_pilates"),
        ("coach", "team_pilates"),
        ("mentor", "team_academy"),
        ("mentor", "team_academy"),
        ("staff", "team_pet"),
        ("staff", "team_pet"),
        ("stylist", "team_styling"),
        ("stylist", "team_styling"),
        ("consultant", "team_ops"),
        ("consultant", "team_ops"),
        ("ops", "team_ops"),
        ("consultant", "team_beauty"),
        ("coach", "team_pilates"),
        ("staff", "team_pet"),
        ("stylist", "team_styling"),
        ("ops", "team_ops"),
    ];
    let emp_surnames = [
        "林", "苏", "许", "周", "顾", "陈", "沈", "陆", "韩", "赵", "萧", "裴", "唐", "宋", "程",
        "傅", "白", "何", "孟", "夏",
    ];
    let emp_givens = [
        "婉清", "晴", "安然", "明远", "嘉禾", "思源", "小满", "星辰", "若溪", "一鸣", "然", "清欢",
        "知行", "书恒", "景明", "言蹊", "清扬", "望舒", "辞镜", "云深",
    ];
    for i in 0..20usize {
        let emp_id = format!("emp_den_{:02}", i + 1);
        let name = format!("{}{}", emp_surnames[i], emp_givens[i]);
        let (role, team_id) = emp_roles[i];
        let seed = EmpSeed {
            id: &emp_id,
            account_id: if i == 0 {
                Some(actor.user_id.as_str())
            } else {
                None
            },
            name: &name,
            role,
            team_id,
            phone: &format!("1380040{:04}", i + 1),
            email: &format!("staff{:02}@vivian.club", i + 1),
        };
        insert_employee(tx, &seed, now - (150 - i as i64) * 86_400_000)?;
    }

    // 300 deterministic members across 4 tiers & 12-month cohorts
    let surnames = [
        "沈", "秦", "江", "温", "叶", "姜", "唐", "许", "宋", "程", "傅", "白", "何", "孟", "夏",
        "梁", "谢", "董", "姚", "严", "彭", "袁", "方", "曹", "丁", "邓", "钟", "魏", "苏", "陆",
    ];
    let givens = [
        "知微", "书瑶", "映月", "南枝", "清欢", "明舒", "若琳", "嘉宁", "知意", "以宁",
    ];
    let tiers = ["black", "vip", "gold", "silver"];
    for i in 0..300usize {
        let member_id = format!("mem_den_{:03}", i + 1);
        let name = format!(
            "{}{}",
            surnames[i % surnames.len()],
            givens[(i / 30) % givens.len()]
        );
        // Realistic club pyramid: 10% black, 25% vip, 40% gold, 25% silver
        let tier = match i % 20 {
            0 | 1 => tiers[0],
            2..=6 => tiers[1],
            7..=14 => tiers[2],
            _ => tiers[3],
        };
        let status = match i % 30 {
            28 => "paused",
            29 => "archived",
            _ => "active",
        };
        let cohort_month = (i % 12) as i64; // 0..11 months ago
        let created_ts = now - (cohort_month * 30 + (i as i64 % 25) + 5) * 86_400_000;
        let exp_days = if i < 18 {
            3 + (i as i64 % 11) // 18 members expiring in 3..13 days
        } else {
            30 + ((i as i64 * 7) % 300)
        };
        let exp_str = iso_date_offset(now, exp_days);
        let owner_id = format!("emp_den_{:02}", (i % 20) + 1);
        let notes = match i % 5 {
            0 => "敏感肌屏障修护客群；定期预约美容护肤",
            1 => "普拉提核心器械月卡活跃学员",
            2 => "宠物洗护与生活陪伴高频会员",
            3 => "私人珠宝与季节胶囊衣橱定制会员",
            _ => "知识学院主题工作坊及春季芳疗沙龙成员",
        };
        let mut custom = json!({
            "cohortMonthsAgo": cohort_month,
            "densityPack": true,
        });
        if exp_days <= 14 {
            custom["expiresInDays"] = json!(exp_days);
            custom["expiresAt"] = json!(day_hour_ms(now, exp_days, 23, 59));
        }
        insert_member(
            tx,
            &member_id,
            None,
            &name,
            &format!("1394000{:04}", i + 1),
            &format!("den{:03}@vivian.demo", i + 1),
            tier,
            status,
            Some(&owner_id),
            Some(&exp_str),
            notes,
            &custom,
            created_ts,
        )?;
    }

    // 640 deterministic appointments across past 90d (540 completed/cancelled) + next 14d (100 scheduled)
    let svcs = [
        ("svc_beauty", 60_i64, 1_i64),
        ("svc_pilates", 50, 4),
        ("svc_academy", 90, 12),
        ("svc_pet", 60, 1),
        ("svc_styling", 75, 1),
        ("svc_aroma", 75, 6),
    ];
    for i in 0..640usize {
        let (svc_id, mins, cap) = svcs[i % svcs.len()];
        let member_idx = (i * 7) % 290; // active/non-archived pool
        let member_id = format!("mem_den_{:03}", member_idx + 1);
        let coach_id = format!("emp_den_{:02}", (i % 20) + 1);
        let (day_off, status, cancel_reason) = if i < 540 {
            let d = -90 + ((i as i64 * 89) / 540);
            if i % 19 == 0 {
                (d, "cancelled", Some("会员行程变更取消"))
            } else {
                (d, "completed", None)
            }
        } else {
            let d = ((i - 540) as i64) % 14;
            (d, "scheduled", None)
        };
        let hour = 9 + ((i / 20) % 10) as u32;
        let start = day_hour_ms(now, day_off, hour, 0);
        let seats = if cap > 1 && i % 7 == 0 { 2 } else { 1 };
        insert_appointment(
            tx,
            &format!("appt_den_{:04}", i + 1),
            svc_id,
            &member_id,
            &coach_id,
            start,
            start + mins * 60_000,
            cap,
            seats,
            status,
            "高密度压测运营排期记录",
            cancel_reason,
            &actor.user_id,
            start - 86_400_000,
        )?;
    }

    // 120 tasks
    let priorities = ["urgent", "high", "normal", "low"];
    for i in 0..120usize {
        let status = match i % 10 {
            0 | 1 => "completed",
            2 | 3 => "in_progress",
            _ => "open",
        };
        let prio = priorities[i % priorities.len()];
        let emp_id = format!("emp_den_{:02}", (i % 20) + 1);
        let mem_id = format!("mem_den_{:03}", (i % 280) + 1);
        let due = day_hour_ms(now, (i as i64 % 14) - 2, 18, 0);
        let done = if status == "completed" {
            Some(now - 3_600_000)
        } else {
            None
        };
        insert_task(
            tx,
            &format!("tsk_den_{:03}", i + 1),
            &format!("压测运营跟进任务 #{:03}", i + 1),
            "用于验证任务筛选、排序与批量统计性能",
            status,
            prio,
            Some(&emp_id),
            Some(&mem_id),
            Some(due),
            done,
            &actor.user_id,
            now - (120 - i as i64) * 600_000,
        )?;
    }

    // 80 dynamic `member_intake` records
    let goals = [
        "敏感肌屏障修护与抗初老",
        "产后核心修复与骨盆稳定",
        "晚宴珠宝与穿搭形象升级",
        "春季精油芳疗助眠舒缓",
    ];
    for i in 0..80usize {
        insert_intake_record(
            tx,
            &format!("int_den_{:03}", i + 1),
            &format!("mem_den_{:03}", (i * 3) + 1),
            goals[i % goals.len()],
            if i % 3 == 0 {
                "酒精与香精轻度敏感，需提前皮试"
            } else {
                "无明确过敏史"
            },
            &actor.user_id,
            now - (80 - i as i64) * 600_000,
        )?;
    }

    // 2 rules
    insert_rule(
        tx,
        "rule_den_01",
        "压测环境敏感肌建档自动派单",
        "record.created",
        &["goal"],
        &json!({ "kind": "predicate", "field": "goal", "op": "eq", "value": "敏感肌屏障修护与抗初老" }),
        "task.create",
        &json!({ "title": "敏感肌复核：{{record.goal}}", "priority": "high", "assigneeEmployeeId": "emp_den_02" }),
        true,
        &actor.user_id,
        now - 5 * 86_400_000,
    )?;
    insert_rule(
        tx,
        "rule_den_02",
        "产后建档评估自动触发（草稿）",
        "record.created",
        &["goal"],
        &json!({ "kind": "predicate", "field": "goal", "op": "eq", "value": "产后核心修复与骨盆稳定" }),
        "task.create",
        &json!({ "title": "产后评估：{{record.goal}}", "priority": "normal", "assigneeEmployeeId": "emp_den_04" }),
        false,
        &actor.user_id,
        now - 2 * 86_400_000,
    )?;

    // 10 KB docs (all 7 flagship docs + 3 extra operational docs)
    ensure_kb_space_and_folders(tx, &actor.user_id, now)?;
    for doc in flagship_kb_docs() {
        seed_kb_doc(tx, &doc, &actor.user_id, now)?;
    }
    for doc in [
        KbDocSeed {
            doc_id: "doc_scn_kpi_dict",
            folder_id: "fld_scn_strategy",
            title: "经营分析核心指标口径字典（SQL 规范）",
            rel_path: "strategy/经营分析核心指标口径字典.md",
            visibility_scope: "staff_published",
            published: true,
            tags: &["指标口径", "SQL", "分析"],
            markdown: "# 经营分析核心指标口径字典\n\n## 1. 营收计算口径\n- 实收预估营收按 `business_services.price_cents * business_appointments.seats_booked / 100.0` 汇总，仅统计 `scheduled` 与 `completed` 状态。\n\n## 2. 续费风险窗口\n- 距 `expires_on` 不足 14 天的有效会员纳入重点续费看板。",
        },
        KbDocSeed {
            doc_id: "doc_scn_jewelry_care",
            folder_id: "fld_scn_handbook",
            title: "珠宝养护与私人品鉴预约说明",
            rel_path: "handbook/珠宝养护与私人品鉴预约说明.md",
            visibility_scope: "member_published",
            published: true,
            tags: &["珠宝穿搭", "品鉴"],
            markdown: "# 珠宝养护与私人品鉴预约说明\n\n## 1. 珍珠与彩宝养护提示\n- 珍珠饰品避免接触香水、芳疗精油及酸性护肤品；黑卡与 VIP 会员享每季度免费超声波清洁养护服务。",
        },
        KbDocSeed {
            doc_id: "doc_scn_privacy_sop",
            folder_id: "fld_scn_sop",
            title: "会员隐私脱敏与导出合规规范",
            rel_path: "sop/会员隐私脱敏与导出合规规范.md",
            visibility_scope: "owner_private",
            published: true,
            tags: &["合规", "脱敏", "权限"],
            markdown: "# 会员隐私脱敏与导出合规规范\n\n## 1. 分析导出脱敏策略\n- 普通员工导出分析数据集或运行只读 SQL 时，手机号与邮箱列自动脱敏；严禁查询 `auth_*`、`approval_*` 等安全系统表。",
        },
    ] {
        seed_kb_doc(tx, &doc, &actor.user_id, now)?;
    }

    // 4 Saved Analytics Artifacts
    insert_analytics_artifact(
        tx,
        "art_scn_tier_pie",
        "300 会员等级占比分布",
        "四级会籍结构（压测样本 n=300）",
        "pie",
        SQL_TIER_PIE,
        &["business_members"],
        &actor.user_id,
        now,
    )?;
    insert_analytics_artifact(
        tx,
        "art_scn_service_revenue_bar",
        "近 90 天服务项目营收排名",
        "6 大服务品类 640 场预约营收对比",
        "bar",
        SQL_SERVICE_REVENUE_BAR,
        &["business_appointments", "business_services"],
        &actor.user_id,
        now,
    )?;
    insert_analytics_artifact(
        tx,
        "art_scn_schedule_table",
        "20 位员工排班负载排行榜",
        "按在职员工已排期节数与总席位排序",
        "table",
        SQL_SCHEDULE_TABLE,
        &["business_employees", "business_appointments"],
        &actor.user_id,
        now,
    )?;
    insert_analytics_artifact(
        tx,
        "art_scn_cohort_line",
        "会员等级 × 活跃状态交叉分布",
        "对比 active / paused / archived 留存健康度",
        "line",
        SQL_COHORT_LINE,
        &["business_members"],
        &actor.user_id,
        now,
    )?;

    // 2 Pending CSCAP Approvals
    seed_pending_approval(
        tx,
        actor,
        "vivian_analytics_density",
        "member.batch_assign",
        &json!({
            "memberIds": ["mem_den_002", "mem_den_003", "mem_den_004"],
            "ownerEmployeeId": "emp_den_01"
        }),
        now,
    )?;
    seed_pending_approval(
        tx,
        actor,
        "vivian_analytics_density",
        "appointment.cancel",
        &json!({
            "appointmentId": "appt_den_0640",
            "reason": "压测演示：释放末班预约席位"
        }),
        now,
    )?;

    Ok(())
}
