import { interfaces } from '@theia/core/shared/inversify';
import { createFileTreeContainer } from '@theia/filesystem/lib/browser/file-tree/file-tree-container';
import { FileNavigatorTree } from '@theia/navigator/lib/browser/navigator-tree';
import { FileNavigatorModel, NavigatorDecoratorService } from '@theia/navigator/lib/browser';
import { FILE_NAVIGATOR_PROPS } from '@theia/navigator/lib/browser/navigator-container';
import { ArkFileNavigatorWidget } from './ark-file-navigator-widget';
import { ExplorerInlineEditService } from './explorer-inline-edit';

export function createArkFileNavigatorWidget(
    parent: interfaces.Container,
    inlineEditor: ExplorerInlineEditService
): ArkFileNavigatorWidget {
    const child = createFileTreeContainer(parent, {
        tree: FileNavigatorTree,
        model: FileNavigatorModel,
        widget: ArkFileNavigatorWidget,
        decoratorService: NavigatorDecoratorService,
        props: FILE_NAVIGATOR_PROPS
    });
    const widget = child.get(ArkFileNavigatorWidget);
    widget.attachInlineEditor(inlineEditor);
    return widget;
}
