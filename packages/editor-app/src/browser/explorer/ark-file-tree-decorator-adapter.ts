import URI from '@theia/core/lib/common/uri';
import { Decoration } from '@theia/core/lib/browser/decorations-service';
import { TreeDecoration } from '@theia/core/lib/browser';
import { FileTreeDecoratorAdapter } from '@theia/filesystem/lib/browser/file-tree';
import { injectable } from '@theia/core/shared/inversify';

/**
 * Keeps git status decorations out of the Explorer tree while preserving other decorations such as problem markers.
 */
@injectable()
export class ArkFileTreeDecoratorAdapter extends FileTreeDecoratorAdapter {
    protected override updateDecorations(oldKeys: IterableIterator<string>, newKeys: IterableIterator<string>): void {
        this.parentDecorations.clear();
        const newDecorations = new Map<string, TreeDecoration.Data>();
        const handleUri = (rawUri: string) => {
            if (!newDecorations.has(rawUri)) {
                const uri = new URI(rawUri);
                const decorations = this.decorationsService.getDecoration(uri, false)
                    .filter(decoration => !this.isGitDecoration(decoration));
                if (decorations.length) {
                    newDecorations.set(rawUri, this.toTheiaDecoration(decorations, false));
                    this.propagateDecorationsByUri(uri, decorations);
                }
            }
        };
        for (const rawUri of oldKeys) {
            handleUri(rawUri);
        }
        for (const rawUri of newKeys) {
            handleUri(rawUri);
        }
        this.decorationsByUri = newDecorations;
    }

    protected isGitDecoration(decoration: Decoration): boolean {
        return decoration.colorId?.startsWith('gitDecoration.') === true;
    }
}
