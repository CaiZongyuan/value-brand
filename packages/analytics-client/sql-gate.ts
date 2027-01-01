export type SqlGateViolationCode =
  | 'INVALID_JSON'
  | 'PARSE_ERROR'
  | 'STATEMENT_COUNT'
  | 'FORBIDDEN_STATEMENT'
  | 'FORBIDDEN_NODE_TYPE'
  | 'FORBIDDEN_TABLE_FUNCTION'
  | 'FORBIDDEN_TABLE'
  | 'FORBIDDEN_TABLE_REF'
  | 'FORBIDDEN_SCHEMA_OR_CATALOG'
  | 'FORBIDDEN_FUNCTION'
  | 'MAX_AST_DEPTH'
  | 'MAX_CTES'
  | 'RECURSIVE_CTE_FORBIDDEN'

export interface SqlGatePolicy {
  allowedTables: readonly string[]
  allowedFunctions?: ReadonlySet<string> | readonly string[]
  maxAstDepth?: number
  maxCtes?: number
  allowRecursiveCte?: boolean
}

export interface SqlGateResult {
  ok: boolean
  code?: SqlGateViolationCode
  reason?: string
  referencedTables: string[]
  referencedFunctions: string[]
  cteNames: string[]
  maxDepthObserved: number
}

export const SQL_GATE_SERIALIZE_QUERY = 'SELECT json_serialize_sql(CAST(? AS VARCHAR))'

export const DEFAULT_MAX_AST_DEPTH = 48
export const DEFAULT_MAX_CTES = 10

export const DEFAULT_SAFE_SQL_FUNCTIONS: ReadonlySet<string> = new Set([
  // Arithmetic, bitwise, and comparison/string operators serialized as FUNCTION nodes by DuckDB
  '+',
  '-',
  '*',
  '/',
  '//',
  '%',
  '^',
  '**',
  '||',
  '~',
  '&',
  '|',
  '<<',
  '>>',
  '~~',
  '!~~',
  '~~*',
  '!~~*',
  '~~~',
  '->',
  '->>',
  // Aggregates
  'count',
  'count_star',
  'sum',
  'avg',
  'mean',
  'min',
  'max',
  'median',
  'mode',
  'stddev',
  'stddev_samp',
  'stddev_pop',
  'variance',
  'var_samp',
  'var_pop',
  'quantile',
  'quantile_cont',
  'quantile_disc',
  'percentile_cont',
  'percentile_disc',
  'approx_count_distinct',
  'first',
  'last',
  'any_value',
  'arg_min',
  'arg_max',
  'string_agg',
  'group_concat',
  'list',
  'array_agg',
  'bool_and',
  'bool_or',
  // Window functions
  'row_number',
  'rank',
  'dense_rank',
  'percent_rank',
  'cume_dist',
  'ntile',
  'lag',
  'lead',
  'first_value',
  'last_value',
  'nth_value',
  // Math and numeric
  'abs',
  'round',
  'ceil',
  'ceiling',
  'floor',
  'trunc',
  'mod',
  'power',
  'pow',
  'sqrt',
  'ln',
  'log',
  'log10',
  'log2',
  'exp',
  'sign',
  'greatest',
  'least',
  'isnan',
  'isinf',
  'isfinite',
  'pi',
  'fdiv',
  'fmod',
  // Null & conditional helpers
  'coalesce',
  'nullif',
  'ifnull',
  'nvl',
  'if',
  'iff',
  'typeof',
  // String functions
  'lower',
  'lcase',
  'upper',
  'ucase',
  'trim',
  'ltrim',
  'rtrim',
  'btrim',
  'length',
  'len',
  'char_length',
  'character_length',
  'octet_length',
  'substr',
  'substring',
  'left',
  'right',
  'concat',
  'concat_ws',
  'replace',
  'split_part',
  'string_split',
  'instr',
  'strpos',
  'position',
  'starts_with',
  'ends_with',
  'prefix',
  'suffix',
  'contains',
  'lpad',
  'rpad',
  'repeat',
  'reverse',
  'printf',
  'format',
  'regexp_matches',
  'regexp_full_match',
  'regexp_replace',
  'regexp_extract',
  'like_escape',
  'ilike_escape',
  'not_like_escape',
  'not_ilike_escape',
  'ascii',
  'unicode',
  'md5',
  'sha256',
  // Date / time functions
  'date_trunc',
  'date_part',
  'date_diff',
  'datediff',
  'date_add',
  'date_sub',
  'extract',
  'strftime',
  'strptime',
  'epoch',
  'epoch_ms',
  'epoch_us',
  'epoch_ns',
  'to_timestamp',
  'make_date',
  'make_timestamp',
  'year',
  'quarter',
  'month',
  'week',
  'day',
  'dayofweek',
  'dayofyear',
  'dow',
  'doy',
  'hour',
  'minute',
  'second',
  'last_day',
  'monthname',
  'dayname',
  'age',
  'now',
  'current_date',
  'current_timestamp',
  'today',
  'time_bucket',
  'timezone',
  'to_days',
  'to_hours',
  'to_minutes',
  'to_seconds',
  'to_months',
  'to_years',
  // Pure read-only JSON/list/struct helpers
  'json_extract',
  'json_extract_string',
  'json_value',
  'json_type',
  'json_array_length',
  'json_keys',
  'json_valid',
  'list_value',
  'struct_pack',
  'struct_extract',
  'list_extract',
  'list_element',
  'array_length',
  'list_count',
  'list_contains',
  'list_distinct',
  'list_sort',
  'array_to_string',
])

const ALLOWED_ROOT_NODE_TYPES = new Set(['SELECT_NODE', 'SET_OPERATION_NODE'])

const FORBIDDEN_NODE_TYPES = new Set([
  'DROP_NODE',
  'DELETE_NODE',
  'UPDATE_NODE',
  'INSERT_NODE',
  'CREATE_NODE',
  'CREATE_MACRO_NODE',
  'ATTACH_NODE',
  'DETACH_NODE',
  'COPY_NODE',
  'PRAGMA_NODE',
  'SET_NODE',
  'INSTALL_NODE',
  'LOAD_NODE',
  'ALTER_NODE',
  'TRANSACTION_NODE',
  'EXPLAIN_NODE',
  'CALL_NODE',
  'EXPORT_NODE',
  'VACUUM_NODE',
  'CHECKPOINT_NODE',
  'MERGE_INTO_NODE',
  'SHOW_REF',
])

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function isUrlOrPathLike(tableName: string): boolean {
  return (
    /^[a-z][a-z0-9+.-]*:\/\//i.test(tableName) ||
    tableName.includes('/') ||
    tableName.includes('\\') ||
    tableName.includes('..') ||
    /\.(csv|tsv|parquet|pq|json|ndjson|jsonl|xlsx|xls|db|duckdb|sqlite|txt|blob|gz|zst)$/i.test(tableName)
  )
}

function extractCteEntries(cteMap: unknown): Array<{ name: string; definition: unknown }> {
  if (!isRecord(cteMap)) return []
  const mapVal = cteMap.map
  if (Array.isArray(mapVal)) {
    const out: Array<{ name: string; definition: unknown }> = []
    for (const entry of mapVal) {
      if (isRecord(entry) && typeof entry.key === 'string') {
        out.push({ name: entry.key, definition: entry.value })
      }
    }
    return out
  }
  if (isRecord(mapVal)) {
    return Object.entries(mapVal).map(([name, definition]) => ({ name, definition }))
  }
  const out: Array<{ name: string; definition: unknown }> = []
  for (const [key, value] of Object.entries(cteMap)) {
    if (key !== 'map' && isRecord(value)) {
      out.push({ name: key, definition: value })
    }
  }
  return out
}

export function formatSqlGateQuery(sql: string): string {
  if (typeof sql !== 'string') {
    throw new TypeError('SQL query must be a string.')
  }
  if (sql.includes('\0')) {
    throw new Error('SQL query must not contain null bytes.')
  }
  return SQL_GATE_SERIALIZE_QUERY
}

export function prepareSelectWithLimit(sql: string, maxRows: number): string {
  if (typeof sql !== 'string') {
    throw new TypeError('SQL query must be a string.')
  }
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > 100_000) {
    throw new RangeError(`maxRows must be an integer between 1 and 100000, received ${String(maxRows)}.`)
  }
  const trimmed = sql.trim().replace(/;+\s*$/, '').trim()
  if (!trimmed) {
    throw new Error('SQL query cannot be empty.')
  }
  const lastLine = trimmed.split(/\r?\n/).at(-1) ?? ''
  const needsNewline = lastLine.includes('--')
  const inner = needsNewline ? `${trimmed}\n` : trimmed
  return `SELECT * FROM (${inner}) AS _vb_q LIMIT ${maxRows + 1}`
}

class GateFailure extends Error {
  constructor(
    readonly code: SqlGateViolationCode,
    message: string,
  ) {
    super(message)
  }
}

export function validateSerializedDuckDbAst(astJson: string, policy: SqlGatePolicy): SqlGateResult {
  const referencedTables = new Set<string>()
  const referencedFunctions = new Set<string>()
  const allCteNames = new Set<string>()
  let maxDepthObserved = 0
  let totalCtes = 0

  const fail = (code: SqlGateViolationCode, reason: string): SqlGateResult => ({
    ok: false,
    code,
    reason,
    referencedTables: [...referencedTables],
    referencedFunctions: [...referencedFunctions],
    cteNames: [...allCteNames],
    maxDepthObserved,
  })

  if (typeof astJson !== 'string' || !astJson.trim()) {
    return fail('INVALID_JSON', 'Serialized DuckDB AST must be a non-empty JSON string.')
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(astJson)
  } catch (err) {
    return fail('INVALID_JSON', `Failed to parse serialized DuckDB AST JSON: ${err instanceof Error ? err.message : String(err)}`)
  }

  if (!isRecord(parsed)) {
    return fail('INVALID_JSON', 'Serialized DuckDB AST root must be a JSON object.')
  }

  if (parsed.error === true) {
    const msg = asString(parsed.error_message) || asString(parsed.error_type) || 'DuckDB parser rejected SQL statement.'
    return fail('PARSE_ERROR', msg)
  }

  if (!Array.isArray(parsed.statements) || parsed.statements.length !== 1) {
    const count = Array.isArray(parsed.statements) ? parsed.statements.length : 0
    return fail('STATEMENT_COUNT', `Exactly 1 SQL statement is required, received ${count}.`)
  }

  const rootStatement = parsed.statements[0]
  if (!isRecord(rootStatement)) {
    return fail('FORBIDDEN_STATEMENT', 'Root statement must be an object.')
  }

  const stmtType = asString(rootStatement.type)
  if (stmtType && stmtType.toUpperCase() !== 'SELECT_STATEMENT') {
    return fail('FORBIDDEN_STATEMENT', `Statement type "${stmtType}" is not allowed.`)
  }

  const rootNode = rootStatement.node
  if (!isRecord(rootNode)) {
    return fail('FORBIDDEN_NODE_TYPE', 'Root statement is missing a query node.')
  }

  const rootNodeType = asString(rootNode.type)
  if (!ALLOWED_ROOT_NODE_TYPES.has(rootNodeType)) {
    return fail(
      'FORBIDDEN_NODE_TYPE',
      `Root query node type "${rootNodeType || '(missing)'}" is not allowed; only SELECT_NODE and SET_OPERATION_NODE are permitted.`,
    )
  }

  const allowedTablesLower = new Set(policy.allowedTables.map((name) => name.trim().toLowerCase()).filter(Boolean))
  const allowedFunctionsLower =
    policy.allowedFunctions instanceof Set
      ? new Set([...policy.allowedFunctions].map((fn) => fn.toLowerCase()))
      : Array.isArray(policy.allowedFunctions)
        ? new Set(policy.allowedFunctions.map((fn) => fn.toLowerCase()))
        : DEFAULT_SAFE_SQL_FUNCTIONS
  const maxAstDepth = policy.maxAstDepth ?? DEFAULT_MAX_AST_DEPTH
  const maxCtes = policy.maxCtes ?? DEFAULT_MAX_CTES
  const allowRecursiveCte = policy.allowRecursiveCte === true

  function assertAllowedQueryNode(node: unknown, label: string) {
    if (!isRecord(node)) {
      throw new GateFailure('FORBIDDEN_NODE_TYPE', `${label} is missing a query node.`)
    }
    const nodeType = asString(node.type)
    if (nodeType === 'RECURSIVE_CTE_NODE') {
      if (!allowRecursiveCte) {
        throw new GateFailure('RECURSIVE_CTE_FORBIDDEN', 'Recursive CTEs are blocked by policy.')
      }
      return
    }
    if (!ALLOWED_ROOT_NODE_TYPES.has(nodeType) && nodeType !== 'CTE_NODE') {
      throw new GateFailure('FORBIDDEN_NODE_TYPE', `${label} has disallowed node type "${nodeType || '(missing)'}".`)
    }
  }

  function walk(value: unknown, depth: number, visibleCtes: ReadonlySet<string>): void {
    if (depth > maxDepthObserved) maxDepthObserved = depth
    if (depth > maxAstDepth) {
      throw new GateFailure('MAX_AST_DEPTH', `AST depth exceeded maximum allowed limit of ${maxAstDepth}.`)
    }
    if (value === null || typeof value !== 'object') return

    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item, depth + 1, visibleCtes)
      }
      return
    }

    const node = value as JsonRecord
    const nodeType = asString(node.type)
    const nodeClass = asString(node.class)

    if (nodeType && (FORBIDDEN_NODE_TYPES.has(nodeType) || (nodeType.endsWith('_STATEMENT') && nodeType !== 'SELECT_STATEMENT'))) {
      throw new GateFailure('FORBIDDEN_NODE_TYPE', `Forbidden AST node type "${nodeType}".`)
    }

    if (nodeType === 'RECURSIVE_CTE_NODE' && !allowRecursiveCte) {
      throw new GateFailure('RECURSIVE_CTE_FORBIDDEN', 'Recursive CTEs are blocked by policy.')
    }

    if (nodeType === 'TABLE_FUNCTION' || nodeClass === 'TABLE_FUNCTION') {
      const fnName = isRecord(node.function) ? asString(node.function.function_name) : asString(node.function_name)
      throw new GateFailure(
        'FORBIDDEN_TABLE_FUNCTION',
        `Table functions are strictly forbidden${fnName ? `: "${fnName}"` : ''}.`,
      )
    }

    if (nodeType === 'BASE_TABLE') {
      const catalog = asString(node.catalog_name).trim().toLowerCase()
      const schema = asString(node.schema_name).trim().toLowerCase()
      const rawTable = asString(node.table_name).trim()
      const tableLower = rawTable.toLowerCase()

      if (!rawTable) {
        throw new GateFailure('FORBIDDEN_TABLE', 'BASE_TABLE reference is missing table_name.')
      }
      if (isUrlOrPathLike(rawTable)) {
        throw new GateFailure('FORBIDDEN_TABLE', `Implicit file or URL table scan is blocked: "${rawTable}".`)
      }
      if (catalog && catalog !== 'memory') {
        throw new GateFailure('FORBIDDEN_SCHEMA_OR_CATALOG', `Cross-catalog table reference is blocked: "${catalog}.${rawTable}".`)
      }
      if (schema && schema !== 'main') {
        const qualified = `${schema}.${tableLower}`
        if (!allowedTablesLower.has(qualified)) {
          throw new GateFailure('FORBIDDEN_SCHEMA_OR_CATALOG', `Schema "${schema}" is not allowed for table "${rawTable}".`)
        }
        referencedTables.add(qualified)
      } else if (!schema && visibleCtes.has(tableLower)) {
        // Valid reference to an in-scope CTE.
      } else if (allowedTablesLower.has(tableLower) || (schema === 'main' && allowedTablesLower.has(`main.${tableLower}`))) {
        referencedTables.add(tableLower)
      } else {
        throw new GateFailure('FORBIDDEN_TABLE', `Table "${rawTable}" is not in the authorized table allowlist.`)
      }
    }

    if (nodeClass === 'FUNCTION' || nodeClass === 'WINDOW') {
      const catalog = asString(node.catalog).trim().toLowerCase()
      const schema = asString(node.schema).trim().toLowerCase()
      if (catalog) {
        throw new GateFailure('FORBIDDEN_SCHEMA_OR_CATALOG', `Cross-catalog function call is blocked: "${catalog}".`)
      }
      if (schema && schema !== 'main') {
        throw new GateFailure('FORBIDDEN_SCHEMA_OR_CATALOG', `Schema-qualified function call is blocked: "${schema}".`)
      }
      const rawFn = asString(node.function_name).trim()
      if (nodeClass === 'FUNCTION' && !rawFn) {
        throw new GateFailure('FORBIDDEN_FUNCTION', 'Function expression is missing function_name.')
      }
      if (rawFn) {
        const fnLower = rawFn.toLowerCase()
        if (!allowedFunctionsLower.has(fnLower)) {
          throw new GateFailure('FORBIDDEN_FUNCTION', `Function "${rawFn}" is not in the safe SQL allowlist.`)
        }
        referencedFunctions.add(fnLower)
      }
    }

    if (nodeType === 'SUBQUERY' || nodeClass === 'SUBQUERY') {
      if (isRecord(node.subquery)) {
        assertAllowedQueryNode(node.subquery.node, 'Subquery')
      }
    }

    if (nodeType === 'SET_OPERATION_NODE') {
      if (node.left !== undefined) assertAllowedQueryNode(node.left, 'Set operation left branch')
      if (node.right !== undefined) assertAllowedQueryNode(node.right, 'Set operation right branch')
      if (Array.isArray(node.children)) {
        for (const child of node.children) {
          assertAllowedQueryNode(child, 'Set operation branch')
        }
      }
    }

    // Extract and validate CTE declarations in order before checking the query body.
    let nextVisibleCtes = visibleCtes
    if (node.cte_map !== undefined && node.cte_map !== null) {
      const entries = extractCteEntries(node.cte_map)
      if (entries.length > 0) {
        const scoped = new Set(visibleCtes)
        for (const entry of entries) {
          totalCtes += 1
          if (totalCtes > maxCtes) {
            throw new GateFailure('MAX_CTES', `CTE count exceeded maximum allowed limit of ${maxCtes}.`)
          }
          const cteNameLower = entry.name.trim().toLowerCase()
          if (!cteNameLower) {
            throw new GateFailure('FORBIDDEN_NODE_TYPE', 'CTE entry is missing a valid name.')
          }
          allCteNames.add(cteNameLower)
          if (isRecord(entry.definition) && isRecord(entry.definition.query)) {
            assertAllowedQueryNode(entry.definition.query.node, `CTE "${entry.name}"`)
            const cteNodeType = isRecord(entry.definition.query.node) ? asString(entry.definition.query.node.type) : ''
            if (cteNodeType === 'RECURSIVE_CTE_NODE' && allowRecursiveCte) {
              scoped.add(cteNameLower)
            }
          }
          walk(entry.definition, depth + 1, scoped)
          scoped.add(cteNameLower)
        }
        nextVisibleCtes = scoped
      }
    }

    for (const [key, child] of Object.entries(node)) {
      if (key === 'cte_map') continue
      walk(child, depth + 1, nextVisibleCtes)
    }
  }

  try {
    walk(rootNode, 0, new Set())
  } catch (err) {
    if (err instanceof GateFailure) {
      return fail(err.code, err.message)
    }
    throw err
  }

  return {
    ok: true,
    referencedTables: [...referencedTables],
    referencedFunctions: [...referencedFunctions],
    cteNames: [...allCteNames],
    maxDepthObserved,
  }
}
