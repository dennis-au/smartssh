// contract: v59
// profileList.mjs — the profile names the relay reports so the app can offer a picker.
//
// Deliberately dumb and deliberately narrow:
//   - it lists *directories* directly under the Hermes profiles root, nothing recursive;
//   - a name must look like a profile (`[A-Za-z0-9][A-Za-z0-9._-]*`), so a stray file, a dotfile or a
//     directory whose name would escape the root is not offered to a picker;
//   - it returns names only. No path, no file content, no token, no per-profile metadata — the list
//     is published by the relay and the relay's responses are not private.
//
// There is no built-in list and no default entry: if the directory is missing the answer is an empty
// list plus a readable reason, which the app shows as "the relay reports 0 profiles". A relay that
// invented a profile name would be deciding which bot the operator connects to.
import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const PROFILES_DIR_ENV = 'SMARTSSH_HERMES_PROFILES_DIR'
const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** `$SMARTSSH_HERMES_PROFILES_DIR`, else `~/.hermes/profiles`. `os.homedir()`, never `HOME`: Windows. */
export function hermesProfilesDir (env = process.env) {
  const override = typeof env?.[PROFILES_DIR_ENV] === 'string' ? env[PROFILES_DIR_ENV].trim() : ''
  return override || join(homedir(), '.hermes', 'profiles')
}

/**
 * @returns {{profiles: string[], dir: string, readable: boolean}}
 * `readable:false` means the directory could not be read at all (missing/unreadable); the app turns
 * that into a sentence instead of showing an empty picker that looks like "no profiles exist".
 */
export function listHermesProfiles ({ dir, env = process.env } = {}) {
  const root = dir ?? hermesProfilesDir(env)
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return { profiles: [], dir: root, readable: false }
  }
  const profiles = entries
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && PROFILE_NAME.test(entry.name))
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b))
  return { profiles, dir: root, readable: true }
}

/** The wire body of `GET /v1/profiles`, in the same `{status, body}` shape `state.mjs` returns so the
 *  route and the store hand the server one kind of result. Names only — nothing about a profile's
 *  contents. */
export function profilesResult ({ profiles }) {
  return { status: 200, body: { profiles } }
}
