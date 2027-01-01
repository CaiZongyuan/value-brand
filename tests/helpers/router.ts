// Minimal zero-dependency Web Fetch API router used exclusively by in-process UI test fixtures.
import type { User } from '../../packages/contracts/index.ts'

export type TestSession = { id: string; expiresAt: Date }
export type TestVars = { user: User; authSession?: TestSession }

export interface TestContext {
  get<K extends keyof TestVars>(key: K): TestVars[K]
  set<K extends keyof TestVars>(key: K, value: TestVars[K]): void
  header(name: string, value: string): void
  json(data: unknown, status?: number | ResponseInit): Response
  body(data: BodyInit | null, status?: number): Response
  req: {
    readonly raw: Request
    readonly url: string
    readonly method: string
    param(name: string): string
    query(): Record<string, string>
    query(name: string): string | undefined
    queries(name: string): string[] | undefined
    header(name: string): string | undefined
    json<T = unknown>(): Promise<T>
    text(): Promise<string>
  }
}

export type TestHandler = (c: TestContext) => Response | Promise<Response>
export type TestMiddleware = (c: TestContext, next: () => Promise<void>) => void | Response | Promise<void | Response>

interface RouteEntry {
  method: string
  pattern: string
  segments: string[]
  handler: TestHandler
}

interface SubRouter {
  prefix: string
  app: TestApp
}

function splitPath(pathname: string): string[] {
  return pathname.split('/').filter(Boolean)
}

function matchPath(segments: string[], actual: string[]): Record<string, string> | null {
  if (segments.length !== actual.length) return null
  const params: Record<string, string> = {}
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    if (seg.startsWith(':')) {
      params[seg.slice(1)] = decodeURIComponent(actual[i])
    } else if (seg !== actual[i]) {
      return null
    }
  }
  return params
}

export class TestApp {
  private middlewares: TestMiddleware[] = []
  private routes: RouteEntry[] = []
  private subRouters: SubRouter[] = []
  private errorHandler?: (error: unknown, c: TestContext) => Response | Promise<Response>

  use(_pattern: string, middleware: TestMiddleware): this {
    this.middlewares.push(middleware)
    return this
  }

  get(path: string, handler: TestHandler): this {
    this.routes.push({ method: 'GET', pattern: path, segments: splitPath(path), handler })
    return this
  }

  post(path: string, handler: TestHandler): this {
    this.routes.push({ method: 'POST', pattern: path, segments: splitPath(path), handler })
    return this
  }

  route(prefix: string, app: TestApp): this {
    this.subRouters.push({ prefix: prefix === '/' ? '' : prefix.replace(/\/+$/, ''), app })
    return this
  }

  onError(handler: (error: unknown, c: TestContext) => Response | Promise<Response>): this {
    this.errorHandler = handler
    return this
  }

  private createContext(
    raw: Request,
    url: URL,
    vars: Partial<TestVars>,
    params: Record<string, string>,
  ): { ctx: TestContext; extraHeaders: Headers } {
    const extraHeaders = new Headers()
    const ctx: TestContext = {
      get: <K extends keyof TestVars>(key: K) => vars[key] as TestVars[K],
      set: <K extends keyof TestVars>(key: K, value: TestVars[K]) => {
        vars[key] = value
      },
      header: (name: string, value: string) => {
        extraHeaders.set(name, value)
      },
      json: (data: unknown, statusOrInit?: number | ResponseInit) => {
        const init: ResponseInit = typeof statusOrInit === 'number' ? { status: statusOrInit } : (statusOrInit ?? {})
        const headers = new Headers(extraHeaders)
        if (init.headers) new Headers(init.headers).forEach((v, k) => headers.set(k, v))
        headers.set('content-type', 'application/json; charset=UTF-8')
        return new Response(JSON.stringify(data), { ...init, headers })
      },
      body: (data: BodyInit | null, status = 200) => {
        const headers = new Headers(extraHeaders)
        return new Response(data, { status, headers })
      },
      req: {
        raw,
        url: raw.url,
        method: raw.method,
        param: (name: string) => params[name] ?? '',
        query: ((name?: string) => {
          if (name === undefined) {
            const out: Record<string, string> = {}
            url.searchParams.forEach((v, k) => {
              if (!(k in out)) out[k] = v
            })
            return out
          }
          return url.searchParams.get(name) ?? undefined
        }) as TestContext['req']['query'],
        queries: (name: string) => {
          const all = url.searchParams.getAll(name)
          return all.length ? all : undefined
        },
        header: (name: string) => raw.headers.get(name) ?? undefined,
        json: <T = unknown>() => raw.json() as Promise<T>,
        text: () => raw.text(),
      },
    }
    return { ctx, extraHeaders }
  }

  private async dispatch(raw: Request, url: URL, vars: Partial<TestVars>): Promise<Response> {
    const pathname = url.pathname
    const actualSegments = splitPath(pathname)
    const method = raw.method.toUpperCase()
    const matchMethod = method === 'HEAD' ? 'GET' : method

    const params: Record<string, string> = {}
    const { ctx } = this.createContext(raw, url, vars, params)

    const runTarget = async (): Promise<Response> => {
      for (const entry of this.routes) {
        if (entry.method !== matchMethod) continue
        const matched = matchPath(entry.segments, actualSegments)
        if (matched) {
          Object.assign(params, matched)
          return await entry.handler(ctx)
        }
      }
      for (const sub of this.subRouters) {
        if (!sub.prefix || pathname === sub.prefix || pathname.startsWith(sub.prefix + '/')) {
          const subUrl = new URL(url.href)
          if (sub.prefix) subUrl.pathname = pathname.slice(sub.prefix.length) || '/'
          const res = await sub.app.dispatch(raw, subUrl, vars)
          if (res.status !== 404 || res.headers.get('x-test-router-miss') !== '1') return res
        }
      }
      return new Response('404 Not Found', { status: 404, headers: { 'x-test-router-miss': '1' } })
    }

    let response: Response | undefined
    let index = 0
    const next = async (): Promise<void> => {
      if (index < this.middlewares.length) {
        const mw = this.middlewares[index++]
        const res = await mw(ctx, next)
        if (res instanceof Response) response = res
        return
      }
      response = await runTarget()
    }

    try {
      await next()
      return response ?? new Response('404 Not Found', { status: 404, headers: { 'x-test-router-miss': '1' } })
    } catch (error) {
      if (this.errorHandler) return await this.errorHandler(error, ctx)
      throw error
    }
  }

  async request(input: string | Request, init?: RequestInit): Promise<Response> {
    const raw =
      input instanceof Request
        ? input
        : new Request(input.startsWith('http://') || input.startsWith('https://') ? input : 'http://localhost' + input, init)
    const url = new URL(raw.url)
    return this.dispatch(raw, url, {})
  }
}
