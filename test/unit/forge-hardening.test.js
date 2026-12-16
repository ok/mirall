import test from 'brittle'
import { FuseV1Options, FuseVersion } from '@electron/fuses'
import { loadConfig } from '../helpers/forge-config.js'

test('REGRESSION (MIR-54: the packaged binary could run as a generic Node): packaged builds flip the fuses', (t) => {
  const fuses = loadConfig().plugins.find((p) => p.name === '@electron-forge/plugin-fuses')
  t.ok(fuses, 'the fuses plugin is configured')
  t.is(fuses?.config.version, FuseVersion.V1)
  t.is(fuses?.config[FuseV1Options.RunAsNode], false)
  t.is(fuses?.config[FuseV1Options.EnableNodeOptionsEnvironmentVariable], false)
  t.is(fuses?.config[FuseV1Options.EnableNodeCliInspectArguments], false)
  t.is(fuses?.config[FuseV1Options.EnableEmbeddedAsarIntegrityValidation], true)
  t.is(fuses?.config[FuseV1Options.OnlyLoadAppFromAsar], true)
})

test('a rig build keeps --inspect and nothing else', (t) => {
  const fuses = loadConfig({ UPGRADE_KEY: 'none', MIRALL_RIG_BUILD: '1' }).plugins.find((p) => p.name === '@electron-forge/plugin-fuses')
  t.is(fuses?.config[FuseV1Options.EnableNodeCliInspectArguments], true)
  t.is(fuses?.config[FuseV1Options.RunAsNode], false)
  t.is(fuses?.config[FuseV1Options.EnableNodeOptionsEnvironmentVariable], false)
  t.is(fuses?.config[FuseV1Options.EnableEmbeddedAsarIntegrityValidation], true)
  t.is(fuses?.config[FuseV1Options.OnlyLoadAppFromAsar], true)
})

test('the worker can read feature-flags.json from the unpacked tree', (t) => {
  const asar = loadConfig().packagerConfig.asar
  t.ok(/feature-flags\.json/.test(asar.unpack), 'the file is unpacked beside the worker, which cannot read the asar')
  t.ok(/package\.json/.test(asar.unpack), 'and package.json, which a back end started without the app reads')
  t.ok(/src\/worker/.test(asar.unpackDir), 'and so is the worker')
})

// Packager 19+ calls each hook as hook({ buildPath, electronVersion, platform, arch }) and awaits
// it. A hook written the older way, positional arguments ending in a callback, gets one object
// and waits on a callback that never comes, so `make` hangs instead of failing.
test('every packager hook takes the single options object', (t) => {
  const { packagerConfig } = loadConfig()
  const hooks = Object.entries(packagerConfig).filter(([key]) => /^(before|after)[A-Z]/.test(key))
  t.ok(hooks.length > 0, 'the config declares packager hooks')
  for (const [key, list] of hooks) {
    for (const hook of list) t.ok(hook.length <= 1, `${key} hook takes at most one argument`)
  }
})
