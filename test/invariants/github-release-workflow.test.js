import test from 'brittle'
import { readFileSync } from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { parse } from 'yaml'

// publish-github-release.yml is the one workflow whose token may write the repo. These pin how
// narrowly: one job, gated like a prod build, attaching files it never replaces. Action pins are
// checked for every workflow in release-workflow-hardening.test.js.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const workflow = parse(readFileSync(path.join(ROOT, '.github/workflows/publish-github-release.yml'), 'utf8'))
const jobs = Object.entries(workflow.jobs)
const steps = jobs.flatMap(([job, { steps: jobSteps = [] }]) => jobSteps.map((step) => ({ job, ...step })))
const stepNamed = (name) => steps.find((step) => step.name === name)

test('it only runs when dispatched by hand', (t) => {
  t.alike(Object.keys(workflow.on), ['workflow_dispatch'])
  t.alike(Object.keys(workflow.on.workflow_dispatch.inputs), ['publish'], 'no input names a version or a ref')
})

test('only the attach job may write, and it waits for the release environment', (t) => {
  t.alike(workflow.permissions, { contents: 'read' })
  t.alike(jobs.map(([name]) => name), ['attach'])
  t.alike(workflow.jobs.attach.permissions, { contents: 'write' }, 'contents only, nothing else')
  t.is(workflow.jobs.attach.environment, 'release', 'the same approval and tag-only rule as a prod build')
})

test('it refuses any ref but a release tag before doing anything else', (t) => {
  const first = workflow.jobs.attach.steps[0]
  t.is(first.name, 'Require a release tag')
  t.ok(first.run.includes('"$GITHUB_REF_TYPE" != "tag"'), 'a branch is refused')
})

test('it fetches only the write-once release paths, over HTTPS', (t) => {
  const fetch = stepNamed('Fetch the released installers')?.run ?? ''
  t.ok(fetch.includes('BASE="https://dl.mirall.app/desktop/releases/v$VERSION"'))
  t.ok(fetch.includes("--proto '=https'"))
  t.ok(fetch.includes('win32-x64/signed/Mirall.msix'), 'the signed MSIX, never the unsigned one')
  t.absent(fetch.includes('/unsigned/'))
})

test('release files are never replaced', (t) => {
  const publish = stepNamed('Create the release or add the files to it')?.run ?? ''
  t.absent(/--clobber/.test(publish))
  t.ok(publish.includes('release files are never replaced'), 'an existing file name stops the job')
})

test('no expression is pasted into a shell script', (t) => {
  const pasted = steps.filter((step) => step.run && /\$\{\{/.test(step.run)).map((step) => step.name)
  t.alike(pasted, [])
})

test('the checkout leaves no token in .git/config', (t) => {
  const checkouts = steps.filter((step) => step.uses?.startsWith('actions/checkout@'))
  t.ok(checkouts.length > 0)
  for (const checkout of checkouts) t.is(checkout.with?.['persist-credentials'], false)
})
