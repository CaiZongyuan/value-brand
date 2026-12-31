import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { verifyWebBuild } from '../../products/config.ts'
import { stageSpeech } from './android-speech.mjs'
import { stageLinux } from '../../scripts/mobile-linux-android.mjs'

const [variant = 'debug', ...options] = process.argv.slice(2)
if (!['debug', 'release'].includes(variant)) throw new Error('Specify debug or release')
const project = join(import.meta.dirname, 'android')
const web = resolve(process.env.VALUE_BRAND_WEB_DIST || join(import.meta.dirname, '../web/dist'))
if (!existsSync(join(web, 'index.html'))) throw new Error('Run pnpm build before packaging Android')
verifyWebBuild(web)
const speech = process.env.VALUE_BRAND_ANDROID_SPEECH
if (speech) stageSpeech(speech, project)
const linux = process.env.VALUE_BRAND_ANDROID_LINUX
if (linux) {
  if (variant !== 'debug') throw new Error('Mobile Linux is limited to Android debug builds')
  await stageLinux(linux, project)
  options.push('-PmobileLinux=true')
}

// The pinned CLI ships the Gradle wrapper, so the project needs no vendored JAR.
const template = join(import.meta.dirname, '../../node_modules/@capacitor/cli/assets/android-template.tar.gz')
const wrapper = 'gradle/wrapper/gradle-wrapper.jar'
execFileSync('tar', ['-xf', template, wrapper], { cwd: project, stdio: 'inherit' })
const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin/java') : 'java'
const task = variant === 'release' ? ':app:assembleRelease' : ':app:assembleDebug'
execFileSync(java, [
  '-classpath', wrapper, 'org.gradle.wrapper.GradleWrapperMain', task, '-PwebDist=' + web, '-PdeviceSpeech=' + !!speech, ...options,
], { cwd: project, stdio: 'inherit' })
