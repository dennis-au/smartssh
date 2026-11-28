#!/usr/bin/env node
// contract: v58
// cli.mjs — the same tools from a shell, for manual checks and for the acceptance evidence.
//
//   node smartssh/hermes/cli.mjs list-tools
//   node smartssh/hermes/cli.mjs list_tabs --profile project-manager
//   node smartssh/hermes/cli.mjs get_context --profile project-manager --tab_id t1
//   node smartssh/hermes/cli.mjs create_proposal --profile project-manager \
//        --tab_id t1 --risk read --command 'uptime'
//
// The token is read from the profile's 0600 file and is never printed; `--profile` is required for
// every relay tool, and there is no default. Exit 0 on success, 1 on a typed failure (prints
// {"code","message"} on stdout), 2 on a usage error.
import { TOOLS, TOOL_NAMES, callTool, readableError } from './tools.mjs'

const USAGE = `usage: node smartssh/hermes/cli.mjs <tool> --profile <name> [--arg value ...]

tools: ${TOOL_NAMES.join(', ')}
       list-tools                 print the tool catalog (no relay call)
options: --profile (required)  --help`

function parseArgs (argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) throw new Error(`unexpected argument ${JSON.stringify(token)}`)
    const key = token.slice(2)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`option ${token} needs a value`)
    args[key] = value
    i += 1
  }
  return args
}

async function main () {
  const [name, ...rest] = process.argv.slice(2)
  if (!name || name === '--help' || name === '-h') {
    process.stdout.write(USAGE + '\n')
    return 0
  }
  if (name === 'list-tools') {
    process.stdout.write(JSON.stringify(TOOLS.map(tool => ({ name: tool.name, required: tool.inputSchema.required })), null, 2) + '\n')
    return 0
  }
  let args
  try {
    args = parseArgs(rest)
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}\n`)
    return 2
  }
  const toolName = name.startsWith('smartssh_') ? name : `smartssh_${name}`
  try {
    const result = await callTool(toolName, args)
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    return 0
  } catch (error) {
    process.stdout.write(JSON.stringify(readableError(error), null, 2) + '\n')
    return 1
  }
}

main().then(code => { process.exitCode = code })
