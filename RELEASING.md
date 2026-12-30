# Releasing

How to publish `@nativescript/devtools` to npm, and the two releases it pins: the DevTools frontend
and sim-capture.

## The npm package

A `v<version>` tag publishes the package. The tag must match `package.json`, and `CHANGELOG.md` must
have a section for that version. `npm run release:prepare` takes care of both.

1. Start from an up-to-date `main` with a clean working tree:

   ```sh
   git switch main && git pull --ff-only
   ```

2. Bump the version and write the changelog section:

   ```sh
   npm run release:prepare            # version from the commits since the last v* tag
   npm run release:prepare -- 1.2.0   # or pick it: 1.2.0, 2.0.0-rc.1, …
   ```

   [git-cliff](https://git-cliff.org) reads the Conventional Commits since the last `v*` tag
   (configured in `cliff.toml`):
   - `feat` bumps the minor version, `fix` and `perf` the patch version, and a breaking change (`!`
     or a `BREAKING CHANGE:` footer) the major version.
   - The changelog lists `feat`, `fix` and `perf` commits, and `build: pin frontend …` commits
     under *Frontend*, using their body. Other types (`docs`, `chore`, `ci`, `test`, `refactor`, …)
     are left out.

   The script updates `package.json`, `package-lock.json` and `CHANGELOG.md`, and commits nothing.

3. Read the new `CHANGELOG.md` section and edit it if a line needs rewording. Users read it, and it
   becomes the GitHub release notes.

4. Commit, tag and push:

   ```sh
   v=$(node -p "require('./package.json').version")
   git commit -am "chore: release v$v"
   git tag "v$v"
   git push origin main "v$v"
   ```

5. Watch the **npm release** workflow (`gh run watch`, or the Actions tab). It:
   - checks the tag against `package.json` and takes the release notes from `CHANGELOG.md`;
   - runs the typecheck and tests, packs the tarball and smoke-tests it;
   - publishes to npm with provenance (trusted publishing, in the `npm-publish` environment);
   - creates the GitHub release with the notes and the tarball.

   A version with a prerelease suffix (`1.2.0-rc.1`) is published under the `next` dist-tag and
   marked as a prerelease on GitHub; any other version goes to `latest`.

6. Check it's out: `npm view @nativescript/devtools dist-tags`. npm can take a few minutes to list
   a new version after the workflow reports success.

npm's trusted publisher for the package names `.github/workflows/secure_nx_release.yml`. Renaming
that file breaks publishing until the npm settings are updated too.

### Commit messages

Since the changelog comes from the commits, write each `feat`/`fix`/`perf` subject as a line for
users: what changed for them, not how. For example
`fix(native-debug): detach LLDB while a CPU profile records`. The scope is shown in bold before the
line.

When a commit pins a new frontend release, give it a body that says what the release changes for
users. That body is its changelog line:

```text
build: pin frontend release-8078.5

Shows the source-mapped position in a profile call's Source row.
```

## The DevTools frontend

The frontend is a fork of Chrome's DevTools frontend, `NativeScript/devtools-frontend`. To release
it, push a `release-<chromium branch>.<n>` tag there (the next `<n>` after the last one):

```sh
cd ../ns-devtools-frontend/devtools-frontend
git tag -a release-8078.6 -m "<what changed>" && git push ns release-8078.6
```

Its workflow builds the frontend and publishes `devtools-frontend.tar.gz` and its `.sha256` as that
tag's release. Then, in this repository:

1. Set `frontend.json` to the new tag and the SHA-256 from the release's
   `devtools-frontend.tar.gz.sha256`.
2. Check the download in a throwaway worktree. Don't fetch in a checkout whose
   `vendor/devtools-frontend` links to a local build:

   ```sh
   git worktree add --detach /tmp/fe-check HEAD
   (cd /tmp/fe-check && node scripts/fetch-frontend.mjs && cat vendor/devtools-frontend/BUILD_INFO)
   git worktree remove --force /tmp/fe-check
   ```

3. Commit it as `build: pin frontend release-<…>`, with a body for the changelog (see above).

The next npm release ships it.

## sim-capture

sim-capture is the helper that streams iOS simulator screens. It has its own tag-triggered release
(`sim-capture-v<n>`, pinned in `sim-capture.json`), and only needs a new one when
`native/sim-capture` changes. The steps are in
[docs/development.md](docs/development.md#the-npm-package).
