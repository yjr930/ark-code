import { Command, CommandRegistry, ContributionProvider, DisposableCollection, MessageService, QuickPickItem } from '@theia/core';
import { FrontendApplicationContribution, open, OpenerService, QuickInputService } from '@theia/core/lib/browser';
import { OS } from '@theia/core/lib/common/os';
import { PreferenceService } from '@theia/core/lib/common/preferences/preference-service';
import URI from '@theia/core/lib/common/uri';
import { getLocalPort } from '@theia/core/lib/electron-browser/messaging/electron-local-ws-connection-source';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { inject, injectable, named } from '@theia/core/shared/inversify';
import { VariableResolverService } from '@theia/variable-resolver/lib/browser';
import { AppContribution } from './app-bar-contribution';
import { AppBarService } from './app-bar-service';

/** Command that opens one of the local OpenSSH configuration files in the editor. */
export const OPEN_SSH_CONFIG_FILE_COMMAND: Command = {
    id: 'remote.ssh.openConfigFile',
    label: 'Open SSH Configuration File...',
    category: 'Remote-SSH'
};

/** Preference that stores the SSH configuration file used for remote connections. */
const SSH_CONFIG_FILE_PREFERENCE = 'remote.ssh.configFile';

const WINDOWS_USER_CONFIG = '${env:USERPROFILE}\\.ssh\\config';
const WINDOWS_SYSTEM_CONFIG = 'C:\\ProgramData\\ssh\\ssh_config';
const UNIX_USER_CONFIG = '${env:HOME}/.ssh/config';
const UNIX_SYSTEM_CONFIG = '/etc/ssh/ssh_config';

/** Template written when the picked configuration file does not exist yet. */
const NEW_SSH_CONFIG_CONTENT = `# SSH configuration used by Ark Code for remote connections.
# Example:
# Host my-server
#   HostName 203.0.113.10
#   User deploy
#   IdentityFile ~/.ssh/my_server_key
`;

interface SshConfigCandidate extends QuickPickItem {
    /** Resolved file system path of the candidate. */
    path: string;
}

/**
 * Adds the command that opens the local OpenSSH configuration file, following the behavior of
 * VS Code Remote-SSH.
 *
 * The command offers the path from the `remote.ssh.configFile` preference, the default user
 * configuration and the system configuration. A missing file is created from a small template before
 * the editor opens it.
 */
@injectable()
export class RemoteSshConfigContribution implements FrontendApplicationContribution {
    @inject(AppBarService)
    protected readonly appBarService: AppBarService;

    @inject(ContributionProvider) @named(AppContribution)
    protected readonly apps: ContributionProvider<AppContribution>;

    @inject(CommandRegistry)
    protected readonly commandRegistry: CommandRegistry;

    @inject(PreferenceService)
    protected readonly preferenceService: PreferenceService;

    @inject(VariableResolverService)
    protected readonly variableResolver: VariableResolverService;

    @inject(QuickInputService)
    protected readonly quickInputService: QuickInputService;

    @inject(OpenerService)
    protected readonly openerService: OpenerService;

    @inject(FileService)
    protected readonly fileService: FileService;

    @inject(MessageService)
    protected readonly messageService: MessageService;

    protected readonly toDispose = new DisposableCollection();

    onStart(): void {
        this.toDispose.push(this.commandRegistry.registerCommand(OPEN_SSH_CONFIG_FILE_COMMAND, {
            execute: () => this.openConfigFile()
        }));
    }

    onStop(): void {
        this.toDispose.dispose();
    }

    protected async openConfigFile(): Promise<void> {
        if (getLocalPort()) {
            this.messageService.info('The local SSH configuration can only be edited from the local window.');
            return;
        }
        const candidates = await this.getCandidates();
        if (candidates.length === 0) {
            return;
        }
        const picked = await this.quickInputService.showQuickPick<SshConfigCandidate>(
            candidates.map(candidate => ({ label: candidate.label, description: candidate.description, path: candidate.path })),
            { placeholder: 'Select the SSH configuration file to open' }
        );
        if (!picked) {
            return;
        }
        const uri = URI.fromFilePath(picked.path);
        try {
            if (!await this.fileService.exists(uri)) {
                await this.fileService.create(uri, NEW_SSH_CONFIG_CONTENT);
            }
            const editor = this.apps.getContributions().find(app => app.id === 'editor');
            if (editor) {
                this.appBarService.setCurrentApp(editor);
            }
            await open(this.openerService, uri, { mode: 'activate' });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.messageService.error(message);
        }
    }

    /** Builds the candidate list with the configured path first and duplicate paths removed. */
    protected async getCandidates(): Promise<SshConfigCandidate[]> {
        const isWindows = OS.backend.isWindows;
        const configured = this.preferenceService.get<string>(SSH_CONFIG_FILE_PREFERENCE, '');
        const rawCandidates: Array<{ raw: string; description: string }> = [];
        if (configured) {
            rawCandidates.push({ raw: configured, description: 'configured' });
        }
        rawCandidates.push({
            raw: isWindows ? WINDOWS_USER_CONFIG : UNIX_USER_CONFIG,
            description: 'user'
        });
        rawCandidates.push({
            raw: isWindows ? WINDOWS_SYSTEM_CONFIG : UNIX_SYSTEM_CONFIG,
            description: 'system'
        });

        const home = isWindows ? undefined : await this.variableResolver.resolve('${env:HOME}');
        const candidates: SshConfigCandidate[] = [];
        const seen = new Set<string>();
        for (const { raw, description } of rawCandidates) {
            const path = await this.resolveCandidate(raw);
            if (!path) {
                continue;
            }
            const key = isWindows ? path.toLowerCase() : path;
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            candidates.push({
                label: this.toLabel(path, home),
                description,
                path
            });
        }
        return candidates;
    }

    /**
     * Resolves the variables of a candidate path, normalizes the separators for the current platform
     * and returns `undefined` when an environment variable used by the path is empty.
     */
    protected async resolveCandidate(raw: string): Promise<string | undefined> {
        if (!raw) {
            return undefined;
        }
        const environmentVariables = Array.from(raw.matchAll(/\$\{env:([^}]+)\}/g), match => match[1]);
        for (const name of environmentVariables) {
            const value = await this.variableResolver.resolve(`\${env:${name}}`);
            if (!value) {
                return undefined;
            }
        }
        const resolved = await this.variableResolver.resolve(raw);
        if (!resolved) {
            return undefined;
        }
        const normalized = OS.backend.isWindows ? resolved.replace(/\//g, '\\') : resolved;
        return normalized.trim() ? normalized : undefined;
    }

    /** Replaces the home directory prefix with `~` on Unix so the picker stays readable. */
    protected toLabel(path: string, home: string | undefined): string {
        if (!home || OS.backend.isWindows) {
            return path;
        }
        const normalizedHome = home.replace(/\/+$/, '');
        if (path === normalizedHome) {
            return '~';
        }
        if (path.startsWith(normalizedHome + '/')) {
            return '~' + path.slice(normalizedHome.length);
        }
        return path;
    }
}
