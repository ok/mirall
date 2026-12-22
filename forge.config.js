const path = require('path')
const fs = require('fs')
const os = require('os')
const { FuseV1Options, FuseVersion } = require('@electron/fuses')

const pkg = require('./package.json')
const appName = pkg.productName || pkg.name

// Debian's Maintainer field is "Name <email>" and is printed by `apt show`. package.json#author is
// a bare name (the About panel prints it that way), so the address is supplied here.
const DEB_MAINTAINER = 'Oliver Kohl <hello@mirall.app>'

// The company that publishes Mirall, shown in the Windows exe's file properties. Without it packager
// takes CompanyName from package.json#author, which is a person. The copyright year is the build's,
// as the About footer's is the running app's.
const PUBLISHER = 'Zsapping Software'

// The hicolor icon map for the deb, read from the directory so it is the single list of sizes.
function linuxIconMap() {
  const dir = path.join(__dirname, 'resources', 'linux', 'icons')
  const entries = fs.readdirSync(dir)
    .map((file) => file.match(/^(\d+x\d+)\.png$/))
    .filter(Boolean)
    .map(([file, size]) => [size, path.join(dir, file)])
  if (entries.length === 0) throw new Error(`no <size>x<size>.png icons in ${dir}`)
  return Object.fromEntries(entries)
}

// The packaged tree's root LICENSE is Electron's, and the deb installer copies exactly that file to
// /usr/share/doc/<name>/copyright. Keep Electron's text under its own name and put the app's
// licence where the package reads it.
function stampLinuxLicense({ buildPath, platform }) {
  if (platform !== 'linux') return
  const electronLicense = path.join(buildPath, 'LICENSE')
  if (fs.existsSync(electronLicense)) fs.renameSync(electronLicense, path.join(buildPath, 'LICENSE.electron.txt'))
  fs.copyFileSync(path.join(__dirname, 'LICENSE'), electronLicense)
}

// The back end reads the identity key from the system store through one native module, shipped as a
// package per system and processor. npm installs only the build machine's, so a build for another
// processor would carry a module its back end cannot load, and a service started at login would
// never unlock. The bundle keeps the target's package and no other, and a build without it fails.
function keepTargetKeyring({ buildPath, platform, arch }) {
  const { keyringPackage } = require('./src/shared/core/keyring-package.js')
  const scope = path.join(buildPath, 'node_modules', '@napi-rs')
  const wanted = keyringPackage(platform, arch).split('/')[1]
  const shipped = fs.existsSync(scope) ? fs.readdirSync(scope).filter((name) => name.startsWith('keyring-')) : []
  if (!shipped.includes(wanted) || !fs.readdirSync(path.join(scope, wanted)).some((file) => file.endsWith('.node'))) {
    throw new Error(
      `@napi-rs/${wanted} is not installed, so this ${platform}-${arch} build could not read the system store. ` +
      `Install it beside the build machine's own: node scripts/build/install-target-keyring.mjs ${platform} ${arch}`
    )
  }
  for (const name of shipped) {
    if (name !== wanted) fs.rmSync(path.join(scope, name), { recursive: true, force: true })
  }
}

// The back end is published as a console program, and Windows gives every console program a console:
// a visible window when the login service's task starts it on the desktop at sign-in, open for as
// long as it runs. The task has no setting that hides it, and a hiding wrapper is what the Task
// Scheduler would end in place of the back end. So the packaged copy is declared a windowed
// program, which gets no console whoever starts it; its pipes to the app are unaffected. The staged
// file may be a hard link to the working tree's, hence the unlink before the write.
function windowBackEnd({ buildPath, platform, arch }) {
  if (platform !== 'win32') return
  const { SUBSYSTEM, readSubsystem, isSigned, withSubsystem } = require('./scripts/build/pe-subsystem.mjs')
  const relative = path.join('node_modules', 'bare-sidecar', 'prebuilds', `win32-${arch}`, 'bare.exe')
  const file = path.join(buildPath, relative)
  if (!fs.existsSync(file)) throw new Error(`${relative} is not in the build, so this build has no back end to start`)
  const bytes = fs.readFileSync(file)
  const subsystem = readSubsystem(bytes)
  if (subsystem === SUBSYSTEM.WINDOWED) return
  if (isSigned(bytes)) throw new Error(`${relative} is signed: declaring it windowed would break its signature`)
  if (subsystem !== SUBSYSTEM.CONSOLE) throw new Error(`${relative} declares subsystem ${subsystem}, neither console nor windowed`)
  fs.unlinkSync(file)
  fs.writeFileSync(file, withSubsystem(bytes, SUBSYSTEM.WINDOWED), { mode: 0o755 })
}

// Bare publishes the back end's program as `bare`, which is all Activity Monitor and `ps` would
// show. The packaged copy carries Mirall's name instead (src/shared/core/back-end-program.js), and
// bare-sidecar's own import map is pointed at it, so the app still finds the program by that
// package's rule. A rename leaves a hard-linked source as it was; the rewritten package.json is
// unlinked first for the same reason. Runs after the universal-prebuilds plugin has settled the
// macOS folder, and before the bundle is signed.
function nameBackEnd({ buildPath, platform }) {
  const { PUBLISHED_NAME, packagedBackEndName } = require('./src/shared/core/back-end-program.js')
  const name = packagedBackEndName(platform)
  if (!name) return
  const sidecar = path.join(buildPath, 'node_modules', 'bare-sidecar')
  const prebuilds = path.join(sidecar, 'prebuilds')
  const dirs = fs.existsSync(prebuilds) ? fs.readdirSync(prebuilds).filter((dir) => dir.startsWith(`${platform}-`)) : []
  let named = 0
  for (const dir of dirs) {
    const published = path.join(prebuilds, dir, PUBLISHED_NAME)
    if (fs.existsSync(published)) fs.renameSync(published, path.join(prebuilds, dir, name))
    if (fs.existsSync(path.join(prebuilds, dir, name))) named++
  }
  if (named === 0) throw new Error(`bare-sidecar has no ${platform} program in the build, so this build has no back end to start`)

  const pkgPath = path.join(sidecar, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  const renamed = (entry) => {
    if (typeof entry === 'string') return entry.replace(new RegExp(`/${PUBLISHED_NAME}$`), `/${name}`)
    if (Array.isArray(entry)) return entry.map(renamed)
    return Object.fromEntries(Object.entries(entry).map(([key, value]) => [key, renamed(value)]))
  }
  const map = pkg.imports?.['#bare']?.[platform]
  if (!map) throw new Error(`bare-sidecar's package.json maps no ${platform} program under #bare`)
  pkg.imports['#bare'][platform] = renamed(map)
  fs.unlinkSync(pkgPath)
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
}

// The `mirall` command is built for the target and staged where the app looks for it
// (src/shared/core/command-line-path.js), before the bundle is signed, so it is signed with it.
function placeCommandLine({ buildPath, platform, arch }) {
  const { bundledCommandLine } = require('./src/shared/core/command-line-path.js')
  const { buildCommandLine } = require('./scripts/build/build-cli.mjs')
  const built = buildCommandLine({ platform, arch })
  const dest = bundledCommandLine({ resourcesPath: path.dirname(buildPath), platform })
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.copyFileSync(built, dest)
  fs.chmodSync(dest, 0o755)
}

// appdmg only hides .background/ and .VolumeIcon.icns by leading dot. Finder
// renders both as soon as the user has "Show hidden files" on (Cmd+Shift+. or
// AppleShowAllFiles=YES). create-dmg / electron-builder also chflags them so
// they stay hidden in column view and other Finder code paths. We do the same
// by re-mounting the produced DMG read-write, applying UF_HIDDEN, and
// reconverting back to ULFO over the original.
function hideDmgInternals(dmgPath) {
  const { execFileSync } = require('child_process')
  const stamp = `${process.pid}-${Date.now()}`
  const tmpDmg = path.join(os.tmpdir(), `mirall-dmg-rw-${stamp}.dmg`)
  const mountPoint = path.join(os.tmpdir(), `mirall-dmg-mnt-${stamp}`)
  try {
    execFileSync('hdiutil', ['convert', dmgPath, '-format', 'UDRW', '-o', tmpDmg, '-quiet'])
    execFileSync('hdiutil', ['attach', '-nobrowse', '-noverify', '-mountpoint', mountPoint, tmpDmg, '-quiet'])
    try {
      for (const name of ['.background', '.VolumeIcon.icns']) {
        const target = path.join(mountPoint, name)
        if (fs.existsSync(target)) execFileSync('chflags', ['-h', 'hidden', target])
      }
    } finally {
      execFileSync('hdiutil', ['detach', mountPoint, '-quiet'])
    }
    execFileSync('hdiutil', ['convert', tmpDmg, '-format', 'ULFO', '-ov', '-o', dmgPath, '-quiet'])
    console.log(`Hid DMG internals on ${path.basename(dmgPath)}`)
  } finally {
    try { fs.rmSync(tmpDmg, { force: true }) } catch {}
  }
}

function getWindowsKitVersion() {
  const root = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin'
  try {
    const dirs = fs.readdirSync(root)
      .filter((d) => /^10\.\d+\.\d+\.\d+$/.test(d))
      .sort()
    if (!dirs.length) return undefined
    return dirs[dirs.length - 1]
  } catch {
    return undefined
  }
}

const isWindows = process.platform === 'win32'

// UPGRADE_KEY sentinel: build a package with no OTA channel at all. Releases
// pass a real `pear://` link; anyone building from source without access to a
// channel key passes this instead. A made-up link is not a substitute — the
// updater decodes the key in its constructor, before it consults its own
// `updates` flag, so a non-key like `pear://none` throws "Invalid Hypercore
// key" at startup and the app never opens.
const NO_UPGRADE = 'none'

// MIRALL_RIG_BUILD=1 packages a local build for mirall-docs-rig, which configures the app through
// MIRALL_* variables and drives it over --inspect. The build marks its bundled package.json
// `rigBuild: true`, which src/main/env-overrides.js reads to honour those variables, and keeps the
// inspect fuse on. It is never a release: prePackage refuses it with an OTA channel or a signing
// identity, and scripts/ci/check-fuses.mjs fails any binary whose inspect fuse is on.
const isRigBuild = () => process.env.MIRALL_RIG_BUILD === '1'

// Forge / electron-packager takes a single `icon` base path and resolves the
// extension per platform (.icns / .ico / .png). Each lives under its own
// platform dir, so we pick the right base at config-load time. CI runs the
// matching platform job on a matching runner, so process.platform on each
// host always matches the artifact being built.
const iconBase = {
  darwin: path.join(__dirname, 'resources', 'darwin', 'icon'),
  win32:  path.join(__dirname, 'resources', 'win32',  'icon'),
  linux:  path.join(__dirname, 'resources', 'linux',  'icon'),
}[process.platform]

let packagerConfig = {
  name: appName,
  executableName: appName,
  appBundleId: 'com.mirall.app',
  appCopyright: `© ${new Date().getFullYear()} ${PUBLISHER}`,
  win32metadata: { CompanyName: PUBLISHER },
  icon: iconBase,
  protocols: [{ name: appName, schemes: [pkg.name] }],
  derefSymlinks: true,
  // Sidecar copy of package.json next to app.asar (Contents/Resources/ on
  // macOS, resources/ elsewhere). The runtime reads it from inside app.asar
  // via require('../../package.json') from src/main/main.js, but the seed-host
  // stage script needs to read #version from a plain file with `node -p` to
  // validate the prod tag matches what CI baked in. See
  // seed-host/scripts/build-stage-artifact.sh.
  extraResource: [
    path.join(__dirname, 'package.json'),
    path.join(__dirname, 'CHANGELOG.md'),
  ],
  // Asar bundles src/main, src/preload and assets/ into a single binary blob
  // so casual users can't browse the renderer source after install. Everything
  // Bare touches must stay on the real filesystem: Bare is a separate C
  // runtime with no asar support, so it can't read JS, .bare modules, or the
  // worker entry from inside the archive. bare-sidecar also chmods its own
  // binary, which would fail on a read-only asar path. Native .node modules
  // need dlopen, which also can't read from asar.
  asar: {
    // unpack matches file basenames (matchBase: true) — covers any native
    // binary anywhere in the tree we may have missed. feature-flags.json is
    // read by the Bare worker from its package root, which is the unpacked tree,
    // and so is package.json when the login service starts the back end without
    // the app: its version and upgrade key make it this build.
    unpack: '{*.{node,bare},feature-flags.json,package.json}',
    // unpackDir matches directory paths relative to the package root.
    // src/worker + src/shared must be unpacked because Bare requires them
    // from the real filesystem. node_modules must be unpacked because Bare
    // requires its own deps from disk. resources must be unpacked so
    // Notification's native backends (NSImage / Toast / libnotify) can read
    // the per-platform icon — those APIs don't traverse asar.
    unpackDir: '{src/worker,src/shared,node_modules,resources}',
  },
  // Inject UPGRADE_KEY into the bundled package.json. readPackageJson can't
  // do this — it only mutates an in-memory copy that's thrown away before
  // asar bundling, so the asar would pick up package.json from disk (which
  // has no upgrade field by design — see hooks.readPackageJson below).
  // afterCopy fires after electron-packager stages files but before asar
  // seals, so edits to buildPath/package.json land in the shipped app.asar.
  // UPGRADE_KEY=none skips the injection: the shipped package.json keeps no
  // `upgrade` field, so main.js takes its updater-less shim path and OTA is
  // off by construction rather than by a launch flag. A rig build adds `rigBuild: true`.
  // Packager hooks take one { buildPath, electronVersion, platform, arch } object, are awaited,
  // and fail by throwing; no callback is passed (forge-hardening.test.js).
  afterCopy: [
    ({ buildPath }) => {
      if (process.env.UPGRADE_KEY === NO_UPGRADE && !isRigBuild()) return
      if (!process.env.UPGRADE_KEY) {
        throw new Error('UPGRADE_KEY env var unset in afterCopy — readPackageJson should have caught this earlier')
      }
      // electron-packager may hardlink/clone files into buildPath for speed,
      // so the staged package.json can share an inode with the source. Writing
      // through that path mutates the working tree. Unlink first to force a
      // fresh inode, then write the modified copy.
      const pkgPath = path.join(buildPath, 'package.json')
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
      if (process.env.UPGRADE_KEY !== NO_UPGRADE) pkg.upgrade = process.env.UPGRADE_KEY
      if (isRigBuild()) pkg.rigBuild = true
      fs.unlinkSync(pkgPath)
      fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
    },
    keepTargetKeyring,
    windowBackEnd,
    nameBackEnd,
    placeCommandLine,
  ],
  afterComplete: [stampLinuxLicense],
  ignore: [
    /^\/\.claude($|\/)/,
    /\/\.github($|\/)/,
    /^\/test($|\/)/,
    /^\/scripts($|\/)/,
    /^\/eslint-rules($|\/)/,
    // src/renderer is bundled into assets/dist by esbuild; the .tsx sources
    // don't ship. src/{main,preload,worker,shared} are part of the runtime
    // and must stay.
    /^\/src\/renderer($|\/)/,
    /^\/tailwind\.config\.js$/,
    /^\/tsconfig\.json$/,
    /^\/forge\.config\.js$/,
    // Top-level docs and dotfiles. LICENSE intentionally kept for legal
    // compliance; everything else is internal noise that has no business
    // shipping to end users.
    /^\/[^/]+\.md$/,
    // docs/ is README material only (hero screenshots, wordmarks) — ~850 KB that
    // nothing reads at runtime but that shipped in every bundle on every platform.
    /^\/docs($|\/)/,
    /^\/\.env(\..*)?$/,
    /^\/\.gitignore$/,
    /^\/\.gitattributes$/,
    /^\/\.editorconfig$/,
    /^\/\.npmrc$/,
    /^\/\.prettierrc.*$/,
    /^\/\.eslintrc.*$/,
    // Sourcemaps from our own build. The `--sources-content=false` flag
    // already strips embedded source code from the .map; this also keeps
    // the file itself out of the bundle so we don't ship 1.8 MB of
    // path-only sourcemap data.
    /^\/assets\/dist\/.*\.map$/,
    // resources/ is mostly package-time inputs read from the source tree by
    // forge makers (DMG layout, MSIX manifest, AppImage staging) — plus
    // resources/brand, the SVG the committed icons are generated from. None
    // of it is read at runtime. Keep only the per-platform Notification
    // icons (resources/{darwin/icon.icns,win32/icon.ico,linux/icon.png}).
    /^\/resources\/brand($|\/)/,
    /^\/resources\/darwin\/dmg($|\/)/,
    /^\/resources\/darwin\/entitlements\.plist$/,
    /^\/resources\/win32\/AppxManifest\.xml$/,
    /^\/resources\/win32\/msix-assets($|\/)/,
    /^\/resources\/linux\/AppRun$/,
    /^\/resources\/linux\/icons($|\/)/,
    // Standalone subprojects and dev-only top-level entries — never loaded by
    // the app at runtime. cloudflare-worker ships its own 286 MB node_modules
    // otherwise. feature-flags.json IS read at runtime (by the worker), so it stays.
    /^\/worktrees($|\/)/,
    /^\/eslint\.config\.[cm]?js$/,
    /^\/renovate\.json$/,
    /^\/package-lock\.json$/,
    /\.DS_Store$/,
    // Non-runtime cruft inside shipped node_modules. Bare loads .js/.json/.node/
    // .bare from disk, so only strip what no runtime reads: sourcemaps, type
    // declarations, TS sources, and doc markdown (LICENSE/NOTICE kept for
    // compliance). No dir-name patterns: test/example dirs are devDep-only in
    // the shipped tree (pruned already) so they'd add runtime risk for ~0 gain.
    /\/node_modules\/.*\.map$/,
    /\/node_modules\/.*\.d\.[cm]?ts$/,
    /\/node_modules\/.*\.tsx?$/,
    /\/node_modules\/.*\/(README|CHANGELOG|CHANGES|HISTORY|CONTRIBUTING|SECURITY|CODE_OF_CONDUCT)(\.(md|markdown|txt|rst))?$/i,
  ],
}

const NOTARIZE_ENV = ['APPLE_ID', 'APPLE_ID_PASSWORD', 'APPLE_TEAM_ID']

// Populated when we sign but can't notarize; the prePackage hook turns it into
// a hard failure. Notarization stays gated on the full credential set (packager
// rejects a partial osxNotarize), so the guard lives outside that gate.
let missingNotarizeEnv = []

if (process.env.APPLE_SIGNING_IDENTITY) {
  packagerConfig = {
    ...packagerConfig,
    osxSign: {
      identity: process.env.APPLE_SIGNING_IDENTITY,
      optionsForFile: () => ({
        entitlements: path.join(__dirname, 'resources', 'darwin', 'entitlements.plist'),
      }),
    },
  }
  missingNotarizeEnv = NOTARIZE_ENV.filter((name) => !process.env[name])
  if (missingNotarizeEnv.length === 0) {
    packagerConfig.osxNotarize = {
      appleId: process.env.APPLE_ID,
      appleIdPassword: process.env.APPLE_ID_PASSWORD,
      teamId: process.env.APPLE_TEAM_ID,
    }
  }
}

module.exports = {
  packagerConfig,

  hooks: {
    // Fail fast if UPGRADE_KEY is unset. Runs only for package/make — `start`
    // doesn't need an upgrade key (the OTA path isn't exercised in dev). The
    // actual injection into the asar's package.json happens in
    // packagerConfig.afterCopy; this hook is a friendly pre-flight check.
    // `none` is a real value, so it passes here and is honoured downstream.
    prePackage: async (_forgeConfig, platform) => {
      if (!process.env.UPGRADE_KEY) {
        throw new Error(
          'UPGRADE_KEY env var is required for electron-forge package/make. ' +
          'In CI it is set by the "Resolve UPGRADE_KEY for channel" step in build-electron.yml. ' +
          'For local builds, set it explicitly: UPGRADE_KEY=pear://<key> npm run make:<platform>. ' +
          `To build without a Pear channel key: UPGRADE_KEY=${NO_UPGRADE} npm run make:<platform>`
        )
      }

      if (isRigBuild() && (process.env.UPGRADE_KEY !== NO_UPGRADE || process.env.APPLE_SIGNING_IDENTITY)) {
        throw new Error(
          'MIRALL_RIG_BUILD=1 packages a local test build for mirall-docs-rig: it honours MIRALL_* ' +
          'variables and --inspect, so it must never be released. Build it unsigned and without an ' +
          `OTA channel: MIRALL_RIG_BUILD=1 UPGRADE_KEY=${NO_UPGRADE} npm run package`
        )
      }

      // Signing without notarizing is a silent downgrade: the build goes green and ships a DMG that
      // Gatekeeper blocks on first launch. Only a throwaway local build may skip it, hence the
      // explicit opt-out.
      if (platform === 'darwin' && missingNotarizeEnv.length > 0 && !process.env.ALLOW_UNNOTARIZED) {
        throw new Error(
          `macOS signing is on (APPLE_SIGNING_IDENTITY is set) but notarization is not: ` +
          `${missingNotarizeEnv.join(', ')} unset. An unnotarized build is signed but still ` +
          'blocked by Gatekeeper, so this fails rather than shipping one. ' +
          'In CI all three come from repo secrets (see the "Make (macOS)" step in build-electron.yml). ' +
          'For a local build that intentionally skips notarization: ALLOW_UNNOTARIZED=1 npm run make:darwin'
        )
      }
    },

    preMake: async () => {
      const out = path.join(__dirname, 'out', 'make')
      try { fs.rmSync(out, { recursive: true, force: true }) } catch {}

      if (process.platform === 'darwin') {
        const mountPoint = `/Volumes/${appName}`
        if (fs.existsSync(mountPoint)) {
          const { execSync } = require('child_process')
          try {
            execSync(`hdiutil detach ${JSON.stringify(mountPoint)} -force`, { stdio: 'ignore' })
            console.log('Detached stale DMG mount at', mountPoint)
          } catch {}
        }
      }

      const manifest = path.join(__dirname, 'resources', 'win32', 'AppxManifest.xml')
      if (fs.existsSync(manifest)) {
        const m = pkg.version.match(/^(\d+)\.(\d+)\.(\d+)(?:-[a-z]+\.?(\d+))?$/i)
        let four = '0.0.0.0'
        if (m) {
          const [, major, minor, patch, pre] = m
          const rev = pre ? (parseInt(pre, 10) % 65536).toString() : '65535'
          four = `${major}.${minor}.${patch}.${rev}`
        }
        const xml = fs.readFileSync(manifest, 'utf-8')
        const updated = xml.replace(/Version="[^"]*"/, `Version="${four}"`)
        fs.writeFileSync(manifest, updated)
        console.log('MSIX version set to', four)
      }
    },

    postMake: async (_forgeConfig, results) => {
      for (const result of results) {
        if (result.platform === 'darwin') {
          for (const artifact of result.artifacts) {
            if (artifact.endsWith('.dmg')) hideDmgInternals(artifact)
          }
        }
        if (result.platform !== 'win32') continue
        for (let i = 0; i < result.artifacts.length; i++) {
          const artifact = result.artifacts[i]
          if (!artifact.endsWith('.msix')) continue
          const dir = path.join(__dirname, 'out', `${appName}-win32-${result.arch}`)
          fs.mkdirSync(dir, { recursive: true })
          const dest = path.join(dir, path.basename(artifact))
          if (artifact !== dest) {
            fs.renameSync(artifact, dest)
            result.artifacts[i] = dest
          }
        }
      }
      if (isWindows) {
        const stage = path.join(__dirname, 'out', 'make')
        try { fs.rmSync(stage, { recursive: true, force: true }) } catch {}
      }
    },
  },

  makers: [
    {
      name: '@electron-forge/maker-dmg',
      platforms: ['darwin'],
      config: {
        name: appName,
        icon: path.join(__dirname, 'resources', 'darwin', 'dmg', 'VolumeIcon.icns'),
        background: path.join(__dirname, 'resources', 'darwin', 'dmg', 'background@2x.png'),
        iconSize: 100,
        format: 'ULFO',
        overwrite: true,
        contents: (opts) => [
          { x: 140, y: 170, type: 'file', path: opts.appPath },
          { x: 400, y: 170, type: 'link', path: '/Applications' },
        ],
        additionalDMGOptions: {
          window: {
            size: { width: 540, height: 390 },
          },
        },
      },
    },
    {
      name: '@electron-forge/maker-msix',
      platforms: ['win32'],
      config: {
        appManifest: path.join(__dirname, 'resources', 'win32', 'AppxManifest.xml'),
        // packageAssets is copied into the MSIX root's `assets/` folder by
        // electron-windows-msix; AppxManifest.xml's Logo / Square*Logo paths
        // resolve against it. Without this, the maker copies its own placeholder
        // assets and the manifest's `assets\*Logo.png` paths fail to resolve,
        // causing Windows to render the default app icon.
        packageAssets: path.join(__dirname, 'resources', 'win32', 'msix-assets'),
        windowsKitVersion: getWindowsKitVersion(),
        sign: false,
      },
    },
    {
      name: '@electron-forge/maker-deb',
      platforms: ['linux'],
      config: {
        options: {
          // The package installs to /usr/lib/<name>/ with a /usr/bin/<name> symlink onto `bin`,
          // so `name` is the dpkg-safe lower-case package name and `bin` the packager's
          // capitalised executable. electron-installer-common marks chrome-sandbox 4755 in the
          // staged tree, so the installed app runs with the Chromium sandbox on.
          name: pkg.name,
          bin: appName,
          productName: appName,
          genericName: 'File Sharing',
          description: pkg.description,
          productDescription:
            'Mirall shares large files directly between the devices of the people you ' +
            'invite. No cloud, no accounts. Files are advertised as metadata and ' +
            'transferred peer-to-peer over encrypted connections.',
          section: 'net',
          maintainer: DEB_MAINTAINER,
          homepage: 'https://mirall.app',
          icon: linuxIconMap(),
          // The installer's own entry with the app's full path: a bare name would start the command-line
          // program, which the app installs under the same name in ~/.local/bin.
          desktopTemplate: path.join(__dirname, 'resources', 'linux', 'mirall.desktop.ejs'),
          categories: ['Network', 'FileTransfer'],
          // xz: dpkg-deb on the Ubuntu runners defaults to zstd, which dpkg before Debian 12
          // cannot unpack.
          compression: 'xz',
          // The deep-link scheme handler, declared statically in the packaged .desktop entry;
          // an AppImage adds the same token at launch (integrateXdgLinux).
          mimeType: packagerConfig.protocols.flatMap((p) => p.schemes).map((s) => `x-scheme-handler/${s}`),
        },
      },
    },
  ],

  plugins: [
    { name: 'electron-forge-plugin-universal-prebuilds', config: {} },
    { name: 'electron-forge-plugin-prune-prebuilds', config: {} },
    // The packaged binary runs only as Mirall: never as a generic Node (ELECTRON_RUN_AS_NODE,
    // NODE_OPTIONS, --inspect), and only from its own app.asar, whose integrity is checked at
    // launch on macOS and Windows. scripts/ci/check-fuses.mjs asserts the result on every build.
    // A rig build (isRigBuild above) keeps --inspect, which mirall-docs-rig drives it through.
    {
      name: '@electron-forge/plugin-fuses',
      config: {
        version: FuseVersion.V1,
        [FuseV1Options.RunAsNode]: false,
        [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
        [FuseV1Options.EnableNodeCliInspectArguments]: isRigBuild(),
        [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
        [FuseV1Options.OnlyLoadAppFromAsar]: true,
      },
    },
  ],
}
