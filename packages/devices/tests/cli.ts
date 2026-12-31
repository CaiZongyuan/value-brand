import { host } from './host.ts'

process.env.NODE_ENV = 'development'
process.env.BETTER_AUTH_URL = 'http://localhost'
export default (await host(undefined, true)).app
