import { QuickInputService } from '@theia/core/lib/common/quick-pick-service';
import URI from '@theia/core/lib/common/uri';
import { inject, injectable } from '@theia/core/shared/inversify';
import { FileService, TextFileContent } from '@theia/filesystem/lib/browser/file-service';
import { FileOperationError, FileOperationResult } from '@theia/filesystem/lib/common/files';
import '../../src/browser/style/workspace-rail.css';

const iconPath = '.arkcode/workspace-icon.json';
const presets = [
    { label: 'Blue', color: '#2563EB' },
    { label: 'Teal', color: '#0F766E' },
    { label: 'Violet', color: '#7C3AED' },
    { label: 'Orange', color: '#C2410C' },
    { label: 'Rose', color: '#BE185D' },
    { label: 'Green', color: '#15803D' },
    { label: 'Indigo', color: '#4F46E5' },
    { label: 'Red', color: '#B91C1C' },
    { label: 'Slate', color: '#475569' }
];

function letter(value: unknown): string | undefined {
    const normalized = typeof value === 'string' ? value.normalize('NFC') : '';
    return /^\p{L}$/u.test(normalized) ? normalized : undefined;
}

function hexColor(value: unknown): string | undefined {
    return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toUpperCase() : undefined;
}

function defaults(uri: URI): { logo: string; color: string } {
    const path = uri.path.toString().replace(/\/+$/, '');
    const name = path.slice(path.lastIndexOf('/') + 1).normalize('NFC');
    const first = name.match(/\p{L}/u)?.[0] ?? 'W';
    // Uppercasing a letter such as ß can produce more than one letter.
    const logo = letter(first.toUpperCase()) ?? first;
    let hash = 0;
    for (const char of uri.withPath(path).toString()) {
        hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    }
    return { logo, color: presets[hash % presets.length].color };
}

@injectable()
export class WorkspaceIcons {
    @inject(FileService)
    protected readonly files: FileService;

    @inject(QuickInputService)
    protected readonly input: QuickInputService;

    async read(uri: URI): Promise<{ logo: string; color: string }> {
        const fallback = defaults(uri);
        try {
            const { data } = await this.load(uri.resolve(iconPath));
            return { logo: letter(data.logo) ?? fallback.logo, color: hexColor(data.color) ?? fallback.color };
        } catch {
            // An unavailable workspace or damaged settings file should still have a usable button.
            return fallback;
        }
    }

    async edit(uri: URI, field: 'logo' | 'color'): Promise<void> {
        const current = await this.read(uri);
        const value = field === 'logo' ? await this.chooseLogo(current.logo) : await this.chooseColor(current.color);
        if (value === undefined) {
            return;
        }

        // Another window may have changed the file while the picker was open.
        const file = uri.resolve(iconPath);
        const { data, source } = await this.load(file);
        if (('logo' in data && !letter(data.logo)) || ('color' in data && !hexColor(data.color))) {
            throw new Error(`Invalid workspace icon in ${file.path}. Expected one letter and a #RRGGBB color.`);
        }
        data[field] = value;
        const text = JSON.stringify(data, undefined, 2) + '\n';
        if (source) {
            const { mtime, etag, encoding } = source;
            await this.files.write(file, text, { mtime, etag, encoding });
        } else {
            // FileService.create also creates the parent directory when needed.
            await this.files.create(file, text, { overwrite: false });
        }
    }

    private async load(file: URI): Promise<{ data: Record<string, unknown>; source?: TextFileContent }> {
        let source: TextFileContent;
        try {
            source = await this.files.read(file, { acceptTextOnly: true });
        } catch (error) {
            if (error instanceof FileOperationError && error.fileOperationResult === FileOperationResult.FILE_NOT_FOUND) {
                return { data: {} };
            }
            throw error;
        }
        let data: unknown;
        try {
            data = JSON.parse(source.value);
        } catch {
            throw new Error(`Invalid JSON in ${file.path}.`);
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            throw new Error(`Expected a JSON object in ${file.path}.`);
        }
        return { data: data as Record<string, unknown>, source };
    }

    private async chooseLogo(value: string): Promise<string | undefined> {
        const prompt = 'Enter one letter or Han character.';
        return letter(await this.input.input({
            title: 'Workspace Logo', value, prompt,
            validateInput: async input => letter(input) ? undefined : prompt
        }));
    }

    private async chooseColor(value: string): Promise<string | undefined> {
        const items = presets.map(({ label, color }) => ({ label, description: color, color }));
        items.push({ label: 'Custom Color...', description: '#RRGGBB', color: '' });
        const choice = await this.input.showQuickPick(items, {
            title: 'Workspace Color', placeholder: 'Choose a color or enter a custom color',
            activeItem: items.find(item => item.color === value) ?? items.at(-1)
        });
        if (!choice || choice.color) {
            return choice?.color;
        }
        const prompt = 'Enter a color in #RRGGBB format.';
        return hexColor(await this.input.input({
            title: 'Custom Workspace Color', value, prompt,
            validateInput: async input => hexColor(input) ? undefined : prompt
        }));
    }
}
