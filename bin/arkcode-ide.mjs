#!/usr/bin/env node
/**
 * Reserved Ark Code IDE command.
 *
 * The IDE ships through its own release channel with ide-<version> tags. A service release installs
 * this launcher as arkcode-ide so the command name stays stable, and the command reports the state
 * of that channel instead of pretending to install or start an IDE.
 *
 * The script uses Node built-ins only.
 */

const helpText = `arkcode-ide (reserved)

The desktop IDE release channel is not implemented yet. The agent-service release installs this
command to reserve the name.

Usage:
  arkcode-ide version   Print the channel state.
  arkcode-ide help      Print this help.
`;

const [command] = process.argv.slice(2);

if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(helpText);
    process.exit(0);
}

if (command === 'version' || command === '--version' || command === '-v') {
    process.stdout.write('arkcode-ide reserved\n');
    process.exit(0);
}

process.stderr.write(`arkcode-ide: ${command} is not available. The Ark Code IDE release channel is not implemented yet, and this command only reserves the name.\n`);
process.stderr.write('Run: arkcode-ide help\n');
process.exit(1);
