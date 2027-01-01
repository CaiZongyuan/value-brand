import { describe, expect, test, vi } from 'vitest'
import {
  BootLockedDuckDbClient,
  SqlGateBlockedError,
  SqlQueryAbortedError,
  SqlQueryTimeoutError,
  buildBootLockdownStatements,
  formatSqlGateQuery,
  prepareSelectWithLimit,
  validateSerializedDuckDbAst,
  type ArrowTableLike,
  type DuckDbConnectionLike,
  type DuckDbWorkerHandle,
  type SqlGatePolicy,
} from './index'

const DEFAULT_POLICY: SqlGatePolicy = {
  allowedTables: ['members', 'appointments', 'services', 'tasks'],
  maxAstDepth: 48,
  maxCtes: 6,
}

function baseTable(table_name: string, schema_name = '', catalog_name = '') {
  return {
    type: 'BASE_TABLE',
    alias: '',
    catalog_name,
    schema_name,
    table_name,
  }
}

function colRef(name: string) {
  return {
    class: 'COLUMN_REF',
    type: 'COLUMN_REF',
    column_names: [name],
  }
}

function fnExpr(function_name: string, children: unknown[] = [], schema = '', catalog = '') {
  return {
    class: 'FUNCTION',
    type: 'FUNCTION',
    function_name,
    schema,
    catalog,
    children,
  }
}

function windowExpr(function_name: string, children: unknown[] = [], partitions: unknown[] = []) {
  return {
    class: 'WINDOW',
    type: `WINDOW_${function_name.toUpperCase()}`,
    function_name,
    schema: '',
    catalog: '',
    children,
    partitions,
    orders: [],
  }
}

function tableFn(function_name: string, children: unknown[] = []) {
  return {
    type: 'TABLE_FUNCTION',
    alias: '',
    function: {
      class: 'FUNCTION',
      type: 'FUNCTION',
      function_name,
      children,
    },
  }
}

function selectNode(opts: {
  select_list?: unknown[]
  from_table?: unknown
  where_clause?: unknown
  group_expressions?: unknown[]
  having?: unknown
  qualify?: unknown
  cte_map?: unknown
} = {}) {
  return {
    type: 'SELECT_NODE',
    modifiers: [],
    cte_map: opts.cte_map ?? { map: [] },
    select_list: opts.select_list ?? [{ class: 'STAR', type: 'STAR' }],
    from_table: opts.from_table ?? baseTable('members'),
    where_clause: opts.where_clause ?? null,
    group_expressions: opts.group_expressions ?? [],
    having: opts.having ?? null,
    qualify: opts.qualify ?? null,
  }
}

function wrapAst(node: unknown, extraStatements: unknown[] = []): string {
  return JSON.stringify({
    error: false,
    statements: [{ node }, ...extraStatements],
  })
}

function makeArrowTable(columns: Array<{ name: string; type: string }>, rows: Record<string, unknown>[]): ArrowTableLike {
  return {
    schema: { fields: columns.map((c) => ({ name: c.name, type: { toString: () => c.type } })) },
    toArray: () => rows.map((row) => ({ toJSON: () => row })),
  }
}

describe('Zero-Differential DuckDB SQL AST Gate (30+ adversarial & valid cases)', () => {
  describe('Valid read-only analytical SQL ASTs PASS', () => {
    test('1. simple SELECT from allowlisted BASE_TABLE passes', () => {
      const ast = wrapAst(selectNode({ from_table: baseTable('members') }))
      const res = validateSerializedDuckDbAst(ast, DEFAULT_POLICY)
      expect(res.ok).toBe(true)
      expect(res.referencedTables).toEqual(['members'])
    })

    test('2. SELECT with main schema prefix passes', () => {
      const ast = wrapAst(selectNode({ from_table: baseTable('members', 'main') }))
      const res = validateSerializedDuckDbAst(ast, DEFAULT_POLICY)
      expect(res.ok).toBe(true)
      expect(res.referencedTables).toEqual(['members'])
    })

    test('3. SELECT with arithmetic, comparison, COALESCE, ROUND, ABS, NULLIF passes', () => {
      const ast = wrapAst(
        selectNode({
          select_list: [
            fnExpr('round', [fnExpr('/', [fnExpr('abs', [colRef('revenue')]), fnExpr('nullif', [colRef('sessions'), { class: 'CONSTANT', value: 0 }])])]),
            fnExpr('coalesce', [colRef('tier'), { class: 'CONSTANT', value: 'standard' }]),
          ],
          where_clause: {
            class: 'COMPARISON',
            type: 'COMPARE_GREATERTHAN',
            left: fnExpr('+', [colRef('visits'), { class: 'CONSTANT', value: 1 }]),
            right: { class: 'CONSTANT', value: 2 },
          },
        }),
      )
      const res = validateSerializedDuckDbAst(ast, DEFAULT_POLICY)
      expect(res.ok).toBe(true)
      expect(res.referencedFunctions).toEqual(expect.arrayContaining(['round', '/', 'abs', 'nullif', 'coalesce', '+']))
    })

    test('4. GROUP BY with aggregates (count/sum/avg/min/max/median) + HAVING passes', () => {
      const ast = wrapAst(
        selectNode({
          select_list: [
            colRef('tier'),
            fnExpr('count', [colRef('member_id')]),
            fnExpr('sum', [colRef('spend')]),
            fnExpr('avg', [colRef('spend')]),
            fnExpr('min', [colRef('spend')]),
            fnExpr('max', [colRef('spend')]),
            fnExpr('median', [colRef('spend')]),
          ],
          group_expressions: [colRef('tier')],
          having: {
            class: 'COMPARISON',
            type: 'COMPARE_GREATERTHAN',
            left: fnExpr('count', [colRef('member_id')]),
            right: { class: 'CONSTANT', value: 5 },
          },
        }),
      )
      expect(validateSerializedDuckDbAst(ast, DEFAULT_POLICY).ok).toBe(true)
    })

    test('5. JOIN across multiple allowlisted tables passes', () => {
      const ast = wrapAst(
        selectNode({
          from_table: {
            type: 'JOIN',
            left: baseTable('appointments'),
            right: baseTable('services'),
            condition: {
              class: 'COMPARISON',
              type: 'COMPARE_EQUAL',
              left: colRef('service_id'),
              right: colRef('id'),
            },
          },
        }),
      )
      const res = validateSerializedDuckDbAst(ast, DEFAULT_POLICY)
      expect(res.ok).toBe(true)
      expect(res.referencedTables).toEqual(['appointments', 'services'])
    })

    test('6. chained CTEs referencing allowlisted table and prior CTE pass', () => {
      const ast = wrapAst(
        selectNode({
          cte_map: {
            map: [
              {
                key: 'active_members',
                value: {
                  query: { node: selectNode({ from_table: baseTable('members') }) },
                },
              },
              {
                key: 'tier_summary',
                value: {
                  query: {
                    node: selectNode({
                      from_table: baseTable('active_members'),
                      select_list: [colRef('tier'), fnExpr('count', [colRef('member_id')])],
                    }),
                  },
                },
              },
            ],
          },
          from_table: baseTable('tier_summary'),
        }),
      )
      const res = validateSerializedDuckDbAst(ast, DEFAULT_POLICY)
      expect(res.ok).toBe(true)
      expect(res.cteNames).toEqual(['active_members', 'tier_summary'])
      expect(res.referencedTables).toEqual(['members'])
    })

    test('7. WINDOW functions (row_number/rank/dense_rank/lag/lead) + QUALIFY pass', () => {
      const ast = wrapAst(
        selectNode({
          select_list: [
            colRef('member_id'),
            windowExpr('row_number', [], [colRef('tier')]),
            windowExpr('rank', [], [colRef('tier')]),
            windowExpr('dense_rank', [], [colRef('tier')]),
            windowExpr('lag', [colRef('spend')], [colRef('tier')]),
            windowExpr('lead', [colRef('spend')], [colRef('tier')]),
          ],
          qualify: {
            class: 'COMPARISON',
            type: 'COMPARE_LESSTHANOREQUALTO',
            left: windowExpr('row_number', [], [colRef('tier')]),
            right: { class: 'CONSTANT', value: 10 },
          },
        }),
      )
      expect(validateSerializedDuckDbAst(ast, DEFAULT_POLICY).ok).toBe(true)
    })

    test('8. SET_OPERATION_NODE (UNION with left/right AND children[] formats) passes', () => {
      const astLeftRight = wrapAst({
        type: 'SET_OPERATION_NODE',
        setop_type: 'UNION',
        left: selectNode({ from_table: baseTable('members') }),
        right: selectNode({ from_table: baseTable('tasks') }),
      })
      expect(validateSerializedDuckDbAst(astLeftRight, DEFAULT_POLICY).ok).toBe(true)

      const astChildren = wrapAst({
        type: 'SET_OPERATION_NODE',
        setop_type: 'UNION',
        children: [
          selectNode({ from_table: baseTable('members') }),
          selectNode({ from_table: baseTable('appointments') }),
        ],
      })
      const res = validateSerializedDuckDbAst(astChildren, DEFAULT_POLICY)
      expect(res.ok).toBe(true)
      expect(res.referencedTables).toEqual(['members', 'appointments'])
    })

    test('9. string, date, CAST, CASE, and nested scalar SUBQUERY pass', () => {
      const ast = wrapAst(
        selectNode({
          select_list: [
            fnExpr('date_trunc', [{ class: 'CONSTANT', value: 'month' }, colRef('created_at')]),
            fnExpr('lower', [fnExpr('trim', [colRef('name')])]),
            {
              class: 'CAST',
              type: 'OPERATOR_CAST',
              child: colRef('price_cents'),
            },
            {
              class: 'CASE',
              type: 'CASE_EXPR',
              case_checks: [{ when_expr: colRef('active'), then_expr: { class: 'CONSTANT', value: 1 } }],
              else_expr: { class: 'CONSTANT', value: 0 },
            },
          ],
          where_clause: {
            class: 'SUBQUERY',
            type: 'SUBQUERY',
            subquery: {
              node: selectNode({ from_table: baseTable('services'), select_list: [colRef('service_id')] }),
            },
          },
        }),
      )
      expect(validateSerializedDuckDbAst(ast, DEFAULT_POLICY).ok).toBe(true)
    })

    test('10. constant SELECT with EMPTY from_table passes', () => {
      const ast = wrapAst(
        selectNode({
          select_list: [fnExpr('+', [{ class: 'CONSTANT', value: 1 }, { class: 'CONSTANT', value: 1 }])],
          from_table: { type: 'EMPTY' },
        }),
      )
      expect(validateSerializedDuckDbAst(ast, DEFAULT_POLICY).ok).toBe(true)
    })
  })

  describe('Adversarial DDL, DML, system commands, table functions & exfiltration BLOCKED', () => {
    test.each([
      ['11. DROP TABLE', { type: 'DROP_NODE' }, 'FORBIDDEN_NODE_TYPE'],
      ['12. DELETE', { type: 'DELETE_NODE' }, 'FORBIDDEN_NODE_TYPE'],
      ['13. UPDATE', { type: 'UPDATE_NODE' }, 'FORBIDDEN_NODE_TYPE'],
      ['14. INSERT', { type: 'INSERT_NODE' }, 'FORBIDDEN_NODE_TYPE'],
      ['15. ATTACH', { type: 'ATTACH_NODE' }, 'FORBIDDEN_NODE_TYPE'],
      ['16. COPY', { type: 'COPY_NODE' }, 'FORBIDDEN_NODE_TYPE'],
      ['17. PRAGMA', { type: 'PRAGMA_NODE' }, 'FORBIDDEN_NODE_TYPE'],
      ['18. SET', { type: 'SET_NODE' }, 'FORBIDDEN_NODE_TYPE'],
      ['19. INSTALL', { type: 'INSTALL_NODE' }, 'FORBIDDEN_NODE_TYPE'],
      ['20. LOAD', { type: 'LOAD_NODE' }, 'FORBIDDEN_NODE_TYPE'],
      ['21. CREATE MACRO', { type: 'CREATE_MACRO_NODE' }, 'FORBIDDEN_NODE_TYPE'],
    ])('%s is blocked with %s', (_label, node, expectedCode) => {
      const res = validateSerializedDuckDbAst(wrapAst(node), DEFAULT_POLICY)
      expect(res.ok).toBe(false)
      expect(res.code).toBe(expectedCode)
    })

    test('22. non-SELECT statement type on root statement is blocked', () => {
      const ast = JSON.stringify({
        error: false,
        statements: [{ type: 'CREATE_STATEMENT', node: selectNode() }],
      })
      const res = validateSerializedDuckDbAst(ast, DEFAULT_POLICY)
      expect(res.ok).toBe(false)
      expect(res.code).toBe('FORBIDDEN_STATEMENT')
    })

    test('23. multi-statement (SELECT 1; DROP TABLE members) is blocked', () => {
      const ast = wrapAst(selectNode(), [{ node: { type: 'DROP_NODE' } }])
      const res = validateSerializedDuckDbAst(ast, DEFAULT_POLICY)
      expect(res.ok).toBe(false)
      expect(res.code).toBe('STATEMENT_COUNT')
    })

    test('24. DuckDB parser error (error: true) for unserializable DDL/DML is blocked', () => {
      const ast = JSON.stringify({
        error: true,
        error_type: 'not implemented',
        error_message: 'Cannot serialize statement of type DROP_STATEMENT',
      })
      const res = validateSerializedDuckDbAst(ast, DEFAULT_POLICY)
      expect(res.ok).toBe(false)
      expect(res.code).toBe('PARSE_ERROR')
    })

    test.each([
      ['25. read_csv_auto', 'read_csv_auto'],
      ['26. read_parquet', 'read_parquet'],
      ['27. read_text', 'read_text'],
      ['28. read_blob', 'read_blob'],
      ['29. duckdb_secrets', 'duckdb_secrets'],
      ['30. duckdb_settings', 'duckdb_settings'],
      ['31. glob', 'glob'],
      ['32. range', 'range'],
    ])('%s TABLE_FUNCTION is strictly blocked', (_label, fnName) => {
      const ast = wrapAst(selectNode({ from_table: tableFn(fnName) }))
      const res = validateSerializedDuckDbAst(ast, DEFAULT_POLICY)
      expect(res.ok).toBe(false)
      expect(res.code).toBe('FORBIDDEN_TABLE_FUNCTION')
      expect(res.reason).toContain(fnName)
    })

    test('33. TABLE_FUNCTION hidden inside CTE + subquery JOIN is blocked', () => {
      const ast = wrapAst(
        selectNode({
          cte_map: {
            map: [
              {
                key: 'sneaky',
                value: {
                  query: {
                    node: selectNode({
                      from_table: {
                        type: 'JOIN',
                        left: baseTable('members'),
                        right: {
                          type: 'SUBQUERY',
                          subquery: { node: selectNode({ from_table: tableFn('duckdb_secrets') }) },
                        },
                      },
                    }),
                  },
                },
              },
            ],
          },
          from_table: baseTable('sneaky'),
        }),
      )
      const res = validateSerializedDuckDbAst(ast, DEFAULT_POLICY)
      expect(res.ok).toBe(false)
      expect(res.code).toBe('FORBIDDEN_TABLE_FUNCTION')
    })

    test.each([
      ['34. getenv', 'getenv'],
      ['35. current_setting', 'current_setting'],
      ['36. query_table', 'query_table'],
      ['37. json_serialize_sql', 'json_serialize_sql'],
    ])('%s disallowed scalar FUNCTION is blocked', (_label, fnName) => {
      const ast = wrapAst(selectNode({ select_list: [fnExpr(fnName, [{ class: 'CONSTANT', value: 'PATH' }])] }))
      const res = validateSerializedDuckDbAst(ast, DEFAULT_POLICY)
      expect(res.ok).toBe(false)
      expect(res.code).toBe('FORBIDDEN_FUNCTION')
    })

    test('38. implicit URL replacement scan BASE_TABLE (http://...) is blocked', () => {
      const ast = wrapAst(selectNode({ from_table: baseTable('https://evil.example/leak.parquet') }))
      const res = validateSerializedDuckDbAst(ast, DEFAULT_POLICY)
      expect(res.ok).toBe(false)
      expect(res.code).toBe('FORBIDDEN_TABLE')
    })

    test('39. implicit file path replacement scan BASE_TABLE (/etc/passwd) is blocked even if mistakenly allowlisted', () => {
      const ast = wrapAst(selectNode({ from_table: baseTable('/etc/passwd') }))
      const res = validateSerializedDuckDbAst(ast, { allowedTables: ['/etc/passwd'] })
      expect(res.ok).toBe(false)
      expect(res.code).toBe('FORBIDDEN_TABLE')
    })

    test('40. unallowlisted BASE_TABLE is blocked', () => {
      const ast = wrapAst(selectNode({ from_table: baseTable('secret_payroll') }))
      const res = validateSerializedDuckDbAst(ast, DEFAULT_POLICY)
      expect(res.ok).toBe(false)
      expect(res.code).toBe('FORBIDDEN_TABLE')
    })

    test('41. system schema (information_schema / pg_catalog) and cross-catalog table references are blocked', () => {
      const infoSchema = validateSerializedDuckDbAst(
        wrapAst(selectNode({ from_table: baseTable('tables', 'information_schema') })),
        DEFAULT_POLICY,
      )
      expect(infoSchema.ok).toBe(false)
      expect(infoSchema.code).toBe('FORBIDDEN_SCHEMA_OR_CATALOG')

      const crossCatalog = validateSerializedDuckDbAst(
        wrapAst(selectNode({ from_table: baseTable('members', 'main', 'attached_db') })),
        DEFAULT_POLICY,
      )
      expect(crossCatalog.ok).toBe(false)
      expect(crossCatalog.code).toBe('FORBIDDEN_SCHEMA_OR_CATALOG')
    })

    test('42. recursive CTE is blocked by default', () => {
      const ast = wrapAst(
        selectNode({
          cte_map: {
            map: [
              {
                key: 'loop_cte',
                value: {
                  query: { node: { type: 'RECURSIVE_CTE_NODE', left: selectNode(), right: selectNode() } },
                },
              },
            ],
          },
          from_table: baseTable('loop_cte'),
        }),
      )
      const res = validateSerializedDuckDbAst(ast, DEFAULT_POLICY)
      expect(res.ok).toBe(false)
      expect(res.code).toBe('RECURSIVE_CTE_FORBIDDEN')
    })

    test('43. max AST depth violation is blocked', () => {
      let expr: Record<string, unknown> = colRef('id')
      for (let i = 0; i < 25; i++) {
        expr = fnExpr('abs', [expr])
      }
      const ast = wrapAst(selectNode({ select_list: [expr] }))
      const res = validateSerializedDuckDbAst(ast, { ...DEFAULT_POLICY, maxAstDepth: 20 })
      expect(res.ok).toBe(false)
      expect(res.code).toBe('MAX_AST_DEPTH')
    })

    test('44. max CTE count violation is blocked', () => {
      const map = Array.from({ length: 4 }, (_, idx) => ({
        key: `cte_${idx}`,
        value: { query: { node: selectNode({ from_table: baseTable('members') }) } },
      }))
      const ast = wrapAst(selectNode({ cte_map: { map }, from_table: baseTable('cte_0') }))
      const res = validateSerializedDuckDbAst(ast, { ...DEFAULT_POLICY, maxCtes: 3 })
      expect(res.ok).toBe(false)
      expect(res.code).toBe('MAX_CTES')
    })

    test('45. malformed JSON and empty statements are blocked', () => {
      expect(validateSerializedDuckDbAst('{not-json', DEFAULT_POLICY).code).toBe('INVALID_JSON')
      expect(validateSerializedDuckDbAst(JSON.stringify({ error: false, statements: [] }), DEFAULT_POLICY).code).toBe('STATEMENT_COUNT')
    })
  })

  describe('SQL helper utilities', () => {
    test('formatSqlGateQuery returns canonical parameterized serialization SQL and rejects null bytes', () => {
      expect(formatSqlGateQuery('SELECT * FROM members')).toBe('SELECT json_serialize_sql(CAST(? AS VARCHAR))')
      expect(() => formatSqlGateQuery('SELECT 1\0; DROP TABLE x')).toThrow()
    })

    test('prepareSelectWithLimit wraps SQL with LIMIT maxRows + 1 and protects trailing line comments', () => {
      expect(prepareSelectWithLimit('SELECT id FROM members;', 1000)).toBe(
        'SELECT * FROM (SELECT id FROM members) AS _vb_q LIMIT 1001',
      )
      expect(prepareSelectWithLimit('SELECT id FROM members -- trailing comment', 50)).toBe(
        'SELECT * FROM (SELECT id FROM members -- trailing comment\n) AS _vb_q LIMIT 51',
      )
      expect(() => prepareSelectWithLimit('SELECT 1', 0)).toThrow()
    })
  })
})

describe('BootLockedDuckDbClient boot lockdown, Arrow IPC ingestion & AbortController terminate()', () => {
  test('executes exact permanent boot lockdown, ingests Arrow IPC after lock, enforces AST gate, and detects truncation', async () => {
    const executedSql: string[] = []
    const insertedTables: Array<{ name: string; byteLength: number }> = []
    const terminate = vi.fn()
    const cancelSent = vi.fn()

    const handle: DuckDbWorkerHandle = {
      worker: { terminate },
      conn: {
        async query(text: string) {
          executedSql.push(text)
          if (text.startsWith('SELECT * FROM (')) {
            return makeArrowTable(
              [
                { name: 'tier', type: 'Utf8' },
                { name: 'cnt', type: 'Int64' },
              ],
              [
                { tier: 'VIP', cnt: 12n },
                { tier: 'standard', cnt: 40n },
                { tier: 'trial', cnt: 7n },
              ],
            )
          }
          return makeArrowTable([], [])
        },
        async prepare(text: string) {
          expect(text).toBe('SELECT json_serialize_sql(CAST(? AS VARCHAR))')
          return {
            async query(sqlParam: unknown) {
              const sql = String(sqlParam)
              const ast = sql.includes('read_csv_auto')
                ? wrapAst(selectNode({ from_table: tableFn('read_csv_auto') }))
                : wrapAst(selectNode({ from_table: baseTable('members') }))
              return makeArrowTable([{ name: 'ast', type: 'Utf8' }], [{ ast }])
            },
            async close() {},
          }
        },
        async insertArrowFromIPCStream(buffer, opts) {
          insertedTables.push({ name: opts.name, byteLength: buffer.byteLength })
        },
        async close() {},
      } as DuckDbConnectionLike & { cancelSent?: () => void },
    }
    ;(handle.conn as unknown as { cancelSent: typeof cancelSent }).cancelSent = cancelSent

    const client = new BootLockedDuckDbClient({
      extensionRepoUrl: 'https://app.internal/assets/duckdb/ext',
      runtimeFactory: async () => handle,
    })

    await client.registerArrowIpcTable('members', new Uint8Array([1, 2, 3, 4]))

    const result = await client.runQuery('SELECT tier, count(*) AS cnt FROM members GROUP BY tier', { maxRows: 2 })
    expect(result.executedLocally).toBe(true)
    expect(result.truncated).toBe(true)
    expect(result.rowCount).toBe(2)
    expect(result.rows).toEqual([
      { tier: 'VIP', cnt: 12 },
      { tier: 'standard', cnt: 40 },
    ])

    // Verify exact permanent boot lockdown statements ran BEFORE Arrow IPC ingestion and user query.
    const expectedLockdown = buildBootLockdownStatements('https://app.internal/assets/duckdb/ext')
    expect(executedSql.slice(0, expectedLockdown.length)).toEqual(expectedLockdown)
    expect(executedSql[expectedLockdown.length]).toBe('DROP TABLE IF EXISTS "members"')
    expect(insertedTables).toEqual([{ name: 'members', byteLength: 4 }])
    expect(executedSql.at(-1)).toBe(
      'SELECT * FROM (SELECT tier, count(*) AS cnt FROM members GROUP BY tier) AS _vb_q LIMIT 3',
    )

    // Blocked SQL must NEVER execute conn.query for the user SQL.
    const countBeforeBlocked = executedSql.length
    await expect(client.runQuery("SELECT * FROM read_csv_auto('secret.csv')")).rejects.toThrow(SqlGateBlockedError)
    expect(executedSql.length).toBe(countBeforeBlocked)
    expect(cancelSent).not.toHaveBeenCalled()

    client.dispose()
    expect(terminate).toHaveBeenCalledTimes(1)
  })

  test('AbortController abort rejects unsettled Wasm query immediately, calls worker.terminate() (never cancelSent), and lazily respawns on next query', async () => {
    let spawnCount = 0
    const terminateSpies: ReturnType<typeof vi.fn>[] = []
    const cancelSentSpy = vi.fn()
    const reingestedBySpawn: number[] = []

    const client = new BootLockedDuckDbClient({
      extensionRepoUrl: '/assets/duckdb/ext',
      runtimeFactory: async () => {
        const mySpawn = ++spawnCount
        const terminate = vi.fn()
        terminateSpies.push(terminate)
        return {
          worker: { terminate },
          conn: {
            async query(text: string) {
              if (text.includes('SLEEP_HANG')) {
                // Simulates synchronous Wasm blocking the Worker so conn.query() NEVER settles after terminate().
                return new Promise<ArrowTableLike>(() => {})
              }
              if (text.startsWith('SELECT * FROM (')) {
                return makeArrowTable([{ name: 'ok', type: 'Int32' }], [{ ok: mySpawn }])
              }
              return makeArrowTable([], [])
            },
            async prepare() {
              return {
                async query() {
                  return makeArrowTable([{ name: 'ast', type: 'Utf8' }], [{ ast: wrapAst(selectNode({ from_table: baseTable('members') })) }])
                },
                async close() {},
              }
            },
            async insertArrowFromIPCStream() {
              reingestedBySpawn.push(mySpawn)
            },
            async close() {},
            cancelSent: cancelSentSpy,
          } as unknown as DuckDbConnectionLike,
        }
      },
    })

    await client.registerArrowIpcTable('members', new Uint8Array([9, 8, 7]))

    const ac = new AbortController()
    const hangingPromise = client.runQuery('SELECT SLEEP_HANG FROM members', { signal: ac.signal })
    await new Promise((r) => setTimeout(r, 15))
    ac.abort()

    await expect(hangingPromise).rejects.toThrow(SqlQueryAbortedError)
    expect(terminateSpies).toHaveLength(1)
    expect(terminateSpies[0]).toHaveBeenCalledTimes(1)
    expect(cancelSentSpy).not.toHaveBeenCalled()
    expect(client.isActive()).toBe(false)

    // Next query lazily respawns worker #2, re-ingests registered Arrow IPC tables, and resolves!
    const recovered = await client.runQuery('SELECT 1 FROM members')
    expect(spawnCount).toBe(2)
    expect(reingestedBySpawn).toEqual([1, 2])
    expect(recovered.rows).toEqual([{ ok: 2 }])

    // Timeout race also terminates worker and rejects with SqlQueryTimeoutError.
    await expect(client.runQuery('SELECT SLEEP_HANG FROM members', { timeoutMs: 25 })).rejects.toThrow(SqlQueryTimeoutError)
    expect(terminateSpies[1]).toHaveBeenCalledTimes(1)
    expect(cancelSentSpy).not.toHaveBeenCalled()
  })
})
