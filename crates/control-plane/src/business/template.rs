use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{BusinessError, BusinessResult, canonical_json, sha256_hex};
use crate::business_definition::schema::{
    BUSINESS_WORKSPACE_SPACE_ID, DefinitionOrigin, DefinitionStatus, FieldDef, FieldType,
    LocalizedLabel, ObjectDef, ObjectStorage, SubjectScope, ViewDef, ViewKind, ViewScope,
};

pub const DEFAULT_DEFINITION_ID: &str = "workspace";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TemplateKind {
    VivianClub,
    Blank,
}

impl TemplateKind {
    pub fn parse(raw: &str) -> BusinessResult<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "vivian_club" | "vivian-club" | "vivian" => Ok(Self::VivianClub),
            "blank" | "empty" => Ok(Self::Blank),
            _ => Err(BusinessError::bad_request(
                "invalid_template_id",
                "不支持的模板 ID，仅支持 vivian_club 或 blank",
            )),
        }
    }

    pub fn id(&self) -> &'static str {
        match self {
            Self::VivianClub => "vivian_club",
            Self::Blank => "blank",
        }
    }

    pub fn version(&self) -> &'static str {
        "1.0.0"
    }

    pub fn title(&self) -> &'static str {
        match self {
            Self::VivianClub => "Vivian Club 会员俱乐部",
            Self::Blank => "空白业务工作区",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateTeamSpec {
    pub team_id: String,
    pub name: String,
    pub description: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateServiceSpec {
    pub service_id: String,
    pub universal_id: String,
    pub name: String,
    pub name_en: String,
    pub module_key: String,
    pub description: String,
    pub unit_minutes: i64,
    pub default_capacity: i64,
    pub price_cents: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateManifest {
    pub template_id: String,
    pub template_version: String,
    pub title: String,
    pub teams: Vec<TemplateTeamSpec>,
    pub services: Vec<TemplateServiceSpec>,
    pub roles: Vec<String>,
    pub member_tiers: Vec<String>,
    pub zero_fake_members: bool,
    #[serde(default)]
    pub objects: Vec<ObjectDef>,
    #[serde(default)]
    pub views: Vec<ViewDef>,
}

pub fn build_manifest(kind: TemplateKind) -> TemplateManifest {
    match kind {
        TemplateKind::VivianClub => TemplateManifest {
            template_id: kind.id().into(),
            template_version: kind.version().into(),
            title: kind.title().into(),
            teams: vec![
                TemplateTeamSpec {
                    team_id: "team_beauty".into(),
                    name: "美容护肤部".into(),
                    description: "负责美容护肤咨询与护理服务".into(),
                },
                TemplateTeamSpec {
                    team_id: "team_pilates".into(),
                    name: "普拉提与瑜伽部".into(),
                    description: "负责私教与小班普拉提、瑜伽课程".into(),
                },
                TemplateTeamSpec {
                    team_id: "team_academy".into(),
                    name: "知识学院部".into(),
                    description: "负责主题沙龙、知识付费与专业培训".into(),
                },
                TemplateTeamSpec {
                    team_id: "team_pet".into(),
                    name: "宠物生活部".into(),
                    description: "负责会员宠物洗护与生活陪伴服务".into(),
                },
                TemplateTeamSpec {
                    team_id: "team_styling".into(),
                    name: "珠宝与穿搭顾问部".into(),
                    description: "负责珠宝搭配与私人形象管理".into(),
                },
                TemplateTeamSpec {
                    team_id: "team_ops".into(),
                    name: "运营管理部".into(),
                    description: "负责会籍管理、排班与服务协调".into(),
                },
            ],
            services: vec![
                TemplateServiceSpec {
                    service_id: "svc_beauty".into(),
                    universal_id: "vivian.service.beauty".into(),
                    name: "美容护肤".into(),
                    name_en: "Beauty & Skincare".into(),
                    module_key: "beauty".into(),
                    description: "定制面部护理与皮肤管理".into(),
                    unit_minutes: 60,
                    default_capacity: 1,
                    price_cents: 68000,
                },
                TemplateServiceSpec {
                    service_id: "svc_pilates".into(),
                    universal_id: "vivian.service.pilates".into(),
                    name: "普拉提与瑜伽".into(),
                    name_en: "Pilates & Yoga".into(),
                    module_key: "pilates".into(),
                    description: "核心塑形私教与小班器械课程".into(),
                    unit_minutes: 50,
                    default_capacity: 4,
                    price_cents: 38000,
                },
                TemplateServiceSpec {
                    service_id: "svc_academy".into(),
                    universal_id: "vivian.service.academy".into(),
                    name: "知识付费与专业培训".into(),
                    name_en: "Academy & Workshops".into(),
                    module_key: "academy".into(),
                    description: "会员专享主题讲座、工作坊与成长课程".into(),
                    unit_minutes: 90,
                    default_capacity: 12,
                    price_cents: 29900,
                },
                TemplateServiceSpec {
                    service_id: "svc_pet".into(),
                    universal_id: "vivian.service.pet".into(),
                    name: "宠物生活服务".into(),
                    name_en: "Pet Care & Grooming".into(),
                    module_key: "pet".into(),
                    description: "会员宠物洗护、美容与日间照护".into(),
                    unit_minutes: 60,
                    default_capacity: 1,
                    price_cents: 26000,
                },
                TemplateServiceSpec {
                    service_id: "svc_styling".into(),
                    universal_id: "vivian.service.styling".into(),
                    name: "珠宝与私人穿搭顾问".into(),
                    name_en: "Jewelry & Private Styling".into(),
                    module_key: "styling".into(),
                    description: "一对一珠宝鉴赏、衣橱规划与场合穿搭".into(),
                    unit_minutes: 75,
                    default_capacity: 1,
                    price_cents: 88000,
                },
            ],
            roles: vec![
                "owner".into(),
                "manager".into(),
                "consultant".into(),
                "coach".into(),
                "stylist".into(),
                "mentor".into(),
                "ops".into(),
            ],
            member_tiers: vec![
                "silver".into(),
                "gold".into(),
                "vip".into(),
                "black".into(),
            ],
            zero_fake_members: true,
            objects: vec![ObjectDef {
                universal_id: "vivian.object.member_intake".into(),
                id: "member_intake".into(),
                label: LocalizedLabel {
                    zh_cn: "会员建档问卷".into(),
                    en: "Member Intake".into(),
                },
                storage: ObjectStorage::DataspaceCollection,
                subject_scope: SubjectScope::Member,
                origin: DefinitionOrigin::Template,
                status: DefinitionStatus::Active,
                archived_at: None,
                fields: vec![
                    FieldDef {
                        universal_id: "vivian.field.member_intake.goal".into(),
                        id: "goal".into(),
                        label: LocalizedLabel {
                            zh_cn: "核心目标".into(),
                            en: "Primary Goal".into(),
                        },
                        field_type: FieldType::String,
                        required: false,
                        indexed: true,
                        options: None,
                        target_object: None,
                        on_delete: None,
                        origin: DefinitionOrigin::Template,
                        status: DefinitionStatus::Active,
                        archived_at: None,
                    },
                    FieldDef {
                        universal_id: "vivian.field.member_intake.allergies".into(),
                        id: "allergies".into(),
                        label: LocalizedLabel {
                            zh_cn: "过敏与注意事项".into(),
                            en: "Allergies & Notes".into(),
                        },
                        field_type: FieldType::Text,
                        required: false,
                        indexed: false,
                        options: None,
                        target_object: None,
                        on_delete: None,
                        origin: DefinitionOrigin::Template,
                        status: DefinitionStatus::Active,
                        archived_at: None,
                    },
                ],
            }],
            views: vec![ViewDef {
                universal_id: Some("vivian.view.member_intake.default".into()),
                id: "member_intake_table".into(),
                object_id: "member_intake".into(),
                label: Some(LocalizedLabel {
                    zh_cn: "建档列表".into(),
                    en: "Intake Table".into(),
                }),
                kind: ViewKind::Table,
                columns: vec!["recordId".into(), "subjectId".into(), "goal".into()],
                default_filters: json!({}),
                default_sort: None,
                scope: ViewScope::Enterprise,
                owner_user_id: None,
                origin: DefinitionOrigin::Template,
                status: DefinitionStatus::Active,
            }],
        },
        TemplateKind::Blank => TemplateManifest {
            template_id: kind.id().into(),
            template_version: kind.version().into(),
            title: kind.title().into(),
            teams: vec![TemplateTeamSpec {
                team_id: "team_general".into(),
                name: "默认团队".into(),
                description: "空白模板初始团队".into(),
            }],
            services: vec![],
            roles: vec!["owner".into(), "manager".into(), "staff".into()],
            member_tiers: vec!["standard".into(), "vip".into()],
            zero_fake_members: true,
            objects: vec![],
            views: vec![],
        },
    }
}

pub struct TemplatePreview {
    pub manifest: TemplateManifest,
    pub services_to_create: Vec<TemplateServiceSpec>,
    pub existing_service_ids: Vec<String>,
    pub teams_to_create: Vec<TemplateTeamSpec>,
    pub existing_team_ids: Vec<String>,
    pub current_definition_revision: i64,
    pub next_definition_revision: i64,
}

pub fn preview_install(conn: &Connection, kind: TemplateKind) -> BusinessResult<TemplatePreview> {
    let manifest = build_manifest(kind);
    let mut services_to_create = Vec::new();
    let mut existing_service_ids = Vec::new();
    for svc in &manifest.services {
        let exists: bool = conn
            .prepare_cached("SELECT 1 FROM business_services WHERE service_id=?1")?
            .exists([&svc.service_id])?;
        if exists {
            existing_service_ids.push(svc.service_id.clone());
        } else {
            services_to_create.push(svc.clone());
        }
    }

    let mut teams_to_create = Vec::new();
    let mut existing_team_ids = Vec::new();
    for team in &manifest.teams {
        let exists: bool = conn
            .prepare_cached("SELECT 1 FROM business_teams WHERE team_id=?1")?
            .exists([&team.team_id])?;
        if exists {
            existing_team_ids.push(team.team_id.clone());
        } else {
            teams_to_create.push(team.clone());
        }
    }

    let current_definition_revision: i64 = conn
        .query_row(
            "SELECT current_revision FROM business_definitions WHERE definition_id=?1",
            [DEFAULT_DEFINITION_ID],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(0);

    Ok(TemplatePreview {
        manifest,
        services_to_create,
        existing_service_ids,
        teams_to_create,
        existing_team_ids,
        current_definition_revision,
        next_definition_revision: current_definition_revision + 1,
    })
}

pub fn apply_install(
    tx: &Transaction<'_>,
    kind: TemplateKind,
    actor_user_id: &str,
    now: i64,
) -> BusinessResult<Value> {
    let manifest = build_manifest(kind);
    let mut created_teams = Vec::new();
    for team in &manifest.teams {
        let inserted = tx.execute(
            "INSERT OR IGNORE INTO business_teams(team_id, name, description, status, revision, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'active', 1, ?4, ?4)",
            params![team.team_id, team.name, team.description, now],
        )?;
        if inserted == 1 {
            created_teams.push(team.team_id.clone());
        }
    }

    let mut created_services = Vec::new();
    for svc in &manifest.services {
        let inserted = tx.execute(
            "INSERT OR IGNORE INTO business_services(
                service_id, name, name_en, module_key, description,
                unit_minutes, default_capacity, price_cents, status,
                universal_id, origin, custom_json, revision, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'active', ?9, 'template', '{}', 1, ?10, ?10)",
            params![
                svc.service_id,
                svc.name,
                svc.name_en,
                svc.module_key,
                svc.description,
                svc.unit_minutes,
                svc.default_capacity,
                svc.price_cents,
                svc.universal_id,
                now,
            ],
        )?;
        if inserted == 1 {
            created_services.push(svc.service_id.clone());
        }
    }

    // Bind installer as owner (idempotent via UNIQUE constraint).
    let binding_id = format!("rb_{}", Uuid::new_v4().simple());
    tx.execute(
        "INSERT OR IGNORE INTO business_role_bindings(
            binding_id, subject_kind, subject_id, role, scope_type, scope_id,
            grant_epoch, granted_by, created_at
         ) VALUES (?1, 'user', ?2, 'owner', 'global', '', 1, ?2, ?3)",
        params![binding_id, actor_user_id, now],
    )?;

    let current_rev: i64 = tx
        .query_row(
            "SELECT current_revision FROM business_definitions WHERE definition_id=?1",
            [DEFAULT_DEFINITION_ID],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(0);
    let next_rev = current_rev + 1;

    let def_val = json!({
        "templateId": manifest.template_id,
        "templateVersion": manifest.template_version,
        "title": manifest.title,
        "roles": manifest.roles,
        "memberTiers": manifest.member_tiers,
        "serviceIds": manifest.services.iter().map(|s| s.service_id.as_str()).collect::<Vec<_>>(),
        "teamIds": manifest.teams.iter().map(|t| t.team_id.as_str()).collect::<Vec<_>>(),
        "spaceId": BUSINESS_WORKSPACE_SPACE_ID,
        "objects": manifest.objects,
        "views": manifest.views,
    });
    let def_canonical = canonical_json(&def_val);
    let def_digest = sha256_hex(def_canonical.as_bytes());

    if current_rev == 0 {
        tx.execute(
            "INSERT INTO business_definitions(
                definition_id, name, current_revision, definition_json, updated_by, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                DEFAULT_DEFINITION_ID,
                manifest.title,
                next_rev,
                def_canonical,
                actor_user_id,
                now,
            ],
        )?;
    } else {
        tx.execute(
            "UPDATE business_definitions
             SET name=?1, current_revision=?2, definition_json=?3, updated_by=?4, updated_at=?5
             WHERE definition_id=?6",
            params![
                manifest.title,
                next_rev,
                def_canonical,
                actor_user_id,
                now,
                DEFAULT_DEFINITION_ID,
            ],
        )?;
    }

    tx.execute(
        "INSERT INTO business_definition_revisions(
            definition_id, revision, definition_json, digest, change_summary, created_by, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            DEFAULT_DEFINITION_ID,
            next_rev,
            def_canonical,
            def_digest,
            format!("Install template {} v{}", manifest.template_id, manifest.template_version),
            actor_user_id,
            now,
        ],
    )?;

    let install_id = format!("tpl_{}", Uuid::new_v4().simple());
    let manifest_json = canonical_json(&serde_json::to_value(&manifest).unwrap_or_else(|_| json!({})));
    tx.execute(
        "INSERT INTO business_template_installs(
            install_id, template_id, template_version, definition_revision,
            manifest_json, installed_by, installed_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            install_id,
            manifest.template_id,
            manifest.template_version,
            next_rev,
            manifest_json,
            actor_user_id,
            now,
        ],
    )?;

    Ok(json!({
        "installId": install_id,
        "templateId": manifest.template_id,
        "templateVersion": manifest.template_version,
        "definitionRevision": next_rev,
        "createdServices": created_services,
        "createdTeams": created_teams,
        "totalTemplateServices": manifest.services.len(),
        "fakeMembersSeeded": 0,
    }))
}
