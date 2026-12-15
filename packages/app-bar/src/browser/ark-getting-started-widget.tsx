import { codicon } from '@theia/core/lib/browser';
import { nls } from '@theia/core/lib/common/nls';
import { injectable } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { GettingStartedWidget } from '@theia/getting-started/lib/browser/getting-started-widget';
import { ARK_OPEN_WORKSPACE_ID } from '../common/workbench-mode';

@injectable()
export class ArkGettingStartedWidget extends GettingStartedWidget {
    protected override doOpenWorkspace = () => this.commandRegistry.executeCommand(ARK_OPEN_WORKSPACE_ID);

    protected override renderStart(): React.ReactNode {
        const action = (label: string, onClick: () => void, onKeyDown: React.KeyboardEventHandler) =>
            <div className='gs-action-container'>
                <a role='button' tabIndex={0} onClick={onClick} onKeyDown={onKeyDown}>{label}</a>
            </div>;

        return <div className='gs-section'>
            <h3 className='gs-section-header'>
                <i className={codicon('folder-opened')} />{nls.localizeByDefault('Start')}
            </h3>
            {action(nls.localizeByDefault('New File...'), this.doCreateFile, this.doCreateFileEnter)}
            {action(nls.localizeByDefault('Open File'), this.doOpenFile, this.doOpenFileEnter)}
            {action(nls.localizeByDefault('Open Workspace'), this.doOpenWorkspace, this.doOpenWorkspaceEnter)}
        </div>;
    }
}
