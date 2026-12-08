import { AbstractDialog, Dialog, DialogProps } from '@theia/core/lib/browser/dialogs';

/** Content class of the about dialog. */
export const ARK_ABOUT_DIALOG_CLASS = 'arkcode-about-dialog';

export interface ArkAboutDialogProps extends DialogProps {
    /** Product name that the backend reports for the running application. */
    readonly applicationName: string;
    /** Version that the backend reports for the running application. */
    readonly version: string;
    /** Opens the repository page of the project in the external browser. */
    readonly openRepository: () => void;
}

/**
 * Modal dialog of the `About Ark Code` entry of the global menu.
 *
 * The dialog shows the product name and the version that the backend reports, so the text follows the packaged
 * application. The button opens the repository page through the opener service of the frontend.
 */
export class ArkAboutDialog extends AbstractDialog<void> {
    protected readonly openRepository: () => void;

    constructor(props: ArkAboutDialogProps) {
        super(props);
        this.openRepository = props.openRepository;
        this.contentNode.classList.add(ARK_ABOUT_DIALOG_CLASS);
        this.contentNode.append(
            this.createText('arkcode-about-dialog-name', props.applicationName),
            this.createText('arkcode-about-dialog-version', props.version ? `Version ${props.version}` : 'Version unknown')
        );
        this.contentNode.append(this.createRepositoryButton());
        this.addCloseAction(this.appendCloseButton(Dialog.OK));
    }

    get value(): void {
        return undefined;
    }

    protected createText(className: string, text: string): HTMLElement {
        const node = document.createElement('div');
        node.classList.add(className);
        node.textContent = text;
        return node;
    }

    protected createRepositoryButton(): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.classList.add('theia-button', 'secondary', 'arkcode-about-dialog-repository');
        button.textContent = 'Open Repository';
        button.addEventListener('click', () => this.openRepository());
        return button;
    }
}
