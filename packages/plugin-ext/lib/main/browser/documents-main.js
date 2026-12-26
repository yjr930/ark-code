"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DocumentsMainImpl = exports.ModelReferenceCollection = void 0;
// *****************************************************************************
// Copyright (C) 2018 Red Hat, Inc. and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************
const plugin_api_rpc_1 = require("../../common/plugin-api-rpc");
const core_1 = require("@theia/core");
const uri_1 = require("@theia/core/lib/common/uri");
const vscode_uri_1 = require("@theia/core/shared/vscode-uri");
const browser_1 = require("@theia/core/lib/browser");
const monaco = require("@theia/monaco-editor-core");
const types_impl_1 = require("../../plugin/types-impl");
/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
class ModelReferenceCollection {
    // Monaco reports UTF-16 code units, not bytes. Limits apply to idle models.
    constructor(maxAge = 30000, maxLength = 8 * 1024 * 1024, maxCount = 32) {
        this.maxAge = maxAge;
        this.maxLength = maxLength;
        this.maxCount = maxCount;
        this.data = new Map();
        this.opening = new Map();
        this.disposed = false;
    }
    dispose() {
        this.disposed = true;
        clearTimeout(this.timer);
        const entries = [...this.data.values()];
        this.data.clear();
        this.opening.clear();
        for (const { ref } of entries) {
            try {
                ref.dispose();
            }
            catch (error) {
                console.error('Failed to release a cached editor reference', error);
            }
        }
    }
    hold(uri) {
        if (this.disposed) {
            return () => { };
        }
        this.opening.set(uri, (this.opening.get(uri) ?? 0) + 1);
        return () => {
            if (this.disposed) {
                return;
            }
            const remaining = this.opening.get(uri) - 1;
            if (remaining > 0) {
                this.opening.set(uri, remaining);
            }
            else {
                this.opening.delete(uri);
                this.cleanup();
            }
        };
    }
    add(ref, grace = 0) {
        if (this.disposed) {
            ref.dispose();
            return false;
        }
        const now = Date.now();
        const previous = this.data.get(ref.object);
        this.data.delete(ref.object);
        this.data.set(ref.object, { ref, expires: now + this.maxAge, protectedUntil: now + grace });
        if (previous && previous.ref !== ref) {
            previous.ref.dispose();
        }
        this.cleanup();
        return true;
    }
    cleanup() {
        clearTimeout(this.timer);
        const now = Date.now();
        let next = Infinity;
        let count = 0;
        let length = 0;
        // Visit newest first. Drop only cache-owned references, never the model.
        for (const [model, entry] of [...this.data].reverse()) {
            const text = model.textEditorModel;
            if (!text.isDisposed?.()) {
                if (model.dirty || text.isAttachedToEditor?.() || (this.opening.size && this.opening.has(text.uri.toString()))) {
                    next = Math.min(next, now + this.maxAge);
                    continue;
                }
                if (entry.protectedUntil > now) {
                    next = Math.min(next, entry.protectedUntil);
                    continue;
                }
                const size = text.getValueLength();
                if (entry.expires > now && count < this.maxCount && length + size <= this.maxLength) {
                    count++;
                    length += size;
                    next = Math.min(next, entry.expires);
                    continue;
                }
            }
            this.data.delete(model);
            entry.ref.dispose();
        }
        if (next < Infinity && !this.disposed) {
            this.timer = setTimeout(() => this.cleanup(), next - now);
        }
    }
}
exports.ModelReferenceCollection = ModelReferenceCollection;
class DocumentsMainImpl {
    constructor(editorsAndDocuments, notebookDocuments, modelService, rpc, openerService, shell, untitledResourceResolver, languageService) {
        this.modelService = modelService;
        this.openerService = openerService;
        this.shell = shell;
        this.untitledResourceResolver = untitledResourceResolver;
        this.languageService = languageService;
        this.syncedModels = new Map();
        this.modelReferenceCache = new ModelReferenceCollection();
        this.saveTimeout = 1750;
        this.toDispose = new core_1.DisposableCollection(this.modelReferenceCache);
        this.proxy = rpc.getProxy(plugin_api_rpc_1.MAIN_RPC_CONTEXT.DOCUMENTS_EXT);
        this.toDispose.push(editorsAndDocuments);
        this.toDispose.push(editorsAndDocuments.onDocumentAdd(documents => documents.forEach(this.onModelAdded, this)));
        this.toDispose.push(editorsAndDocuments.onDocumentRemove(documents => documents.forEach(this.onModelRemoved, this)));
        this.toDispose.push(modelService.onModelModeChanged(this.onModelChanged, this));
        this.toDispose.push(notebookDocuments.onDidAddNotebookCellModel(this.onModelAdded, this));
        this.toDispose.push(modelService.onModelSaved(m => {
            this.proxy.$acceptModelSaved(m.textEditorModel.uri);
        }));
        this.toDispose.push(modelService.onModelWillSave(async (e) => {
            const saveReason = e.options?.saveReason ?? browser_1.SaveReason.Manual;
            const edits = await this.proxy.$acceptModelWillSave(new uri_1.default(e.model.uri).toComponents(), saveReason.valueOf(), this.saveTimeout);
            const editOperations = [];
            for (const edit of edits) {
                const { range, text } = edit;
                if (!range && !text) {
                    continue;
                }
                if (range && range.startLineNumber === range.endLineNumber && range.startColumn === range.endColumn && !edit.text) {
                    continue;
                }
                editOperations.push({
                    range: range ? monaco.Range.lift(range) : e.model.textEditorModel.getFullModelRange(),
                    /* eslint-disable-next-line no-null/no-null */
                    text: text || null,
                    forceMoveMarkers: edit.forceMoveMarkers
                });
            }
            e.model.textEditorModel.applyEdits(editOperations);
        }));
        this.toDispose.push(modelService.onModelDirtyChanged(m => {
            this.proxy.$acceptDirtyStateChanged(m.textEditorModel.uri, m.dirty);
        }));
        this.toDispose.push(modelService.onModelEncodingChanged(e => {
            this.proxy.$acceptEncodingChanged(e.model.textEditorModel.uri, e.encoding);
        }));
    }
    dispose() {
        this.toDispose.dispose();
    }
    onModelChanged(event) {
        const modelUrl = event.model.textEditorModel.uri;
        if (this.syncedModels.has(modelUrl.toString())) {
            this.proxy.$acceptModelModeChanged(modelUrl, event.oldModeId, event.model.languageId);
        }
    }
    onModelAdded(model) {
        const modelUri = model.textEditorModel.uri;
        const key = modelUri.toString();
        const toDispose = new core_1.DisposableCollection(model.textEditorModel.onDidChangeContent(e => this.proxy.$acceptModelChanged(modelUri, {
            eol: e.eol,
            versionId: e.versionId,
            reason: e.isRedoing ? types_impl_1.TextDocumentChangeReason.Redo : e.isUndoing ? types_impl_1.TextDocumentChangeReason.Undo : undefined,
            changes: e.changes.map(c => ({
                text: c.text,
                range: c.range,
                rangeLength: c.rangeLength,
                rangeOffset: c.rangeOffset
            }))
        }, model.dirty)), core_1.Disposable.create(() => this.syncedModels.delete(key)));
        this.syncedModels.set(key, toDispose);
        this.toDispose.push(toDispose);
    }
    onModelRemoved(url) {
        const model = this.syncedModels.get(url.toString());
        if (model) {
            model.dispose();
        }
    }
    async $tryCreateDocument(options) {
        const language = options?.language && this.languageService.getExtension(options.language);
        const content = options?.content;
        const encoding = options?.encoding;
        const resource = await this.untitledResourceResolver.createUntitledResource(content, language, undefined, encoding);
        return monaco.Uri.parse(resource.uri.toString());
    }
    async $tryShowDocument(uri, options) {
        // Removing try-catch block here makes it not possible to handle errors.
        // Following message is appeared in browser console
        //   - Uncaught (in promise) Error: Cannot read property 'message' of undefined.
        try {
            const editorOptions = DocumentsMainImpl.toEditorOpenerOptions(this.shell, options);
            const resource = vscode_uri_1.URI.revive(uri);
            const uriArg = new uri_1.default(resource);
            const release = this.modelReferenceCache.hold(resource.toString());
            try {
                const opener = await this.openerService.getOpener(uriArg, editorOptions);
                await opener.open(uriArg, editorOptions);
            }
            finally {
                release();
            }
        }
        catch (err) {
            throw new Error(err);
        }
    }
    async $trySaveDocument(uri) {
        return this.modelService.save(new uri_1.default(vscode_uri_1.URI.revive(uri)));
    }
    async $tryOpenDocument(uri, encoding) {
        // Convert URI to Theia URI
        const theiaUri = new uri_1.default(vscode_uri_1.URI.revive(uri));
        // Create model reference
        const ref = await this.modelService.createModelReference(theiaUri);
        if (ref.object && !this.modelReferenceCache.disposed) {
            // If we have encoding option, make sure to apply it
            if (encoding && ref.object.setEncoding) {
                try {
                    await ref.object.setEncoding(encoding, 1 /* EncodingMode.Decode */);
                }
                catch (e) {
                    // If encoding fails, log error but continue
                    console.error(`Failed to set encoding ${encoding} for ${theiaUri.toString()}`, e);
                }
            }
            // The extension reads its synchronized document after this RPC returns.
            // Even oversized documents need time to cross that boundary.
            return this.modelReferenceCache.add(ref, 1000);
        }
        else {
            ref.dispose();
            return false;
        }
    }
    static toEditorOpenerOptions(shell, options) {
        if (!options) {
            return undefined;
        }
        let range;
        if (options.selection) {
            const selection = options.selection;
            range = {
                start: { line: selection.startLineNumber - 1, character: selection.startColumn - 1 },
                end: { line: selection.endLineNumber - 1, character: selection.endColumn - 1 }
            };
        }
        /* fall back to side group -> split relative to the active widget */
        let widgetOptions = { mode: 'split-right' };
        let viewColumn = options.viewColumn;
        if (viewColumn === -2) {
            /* show besides -> compute current column and adjust viewColumn accordingly */
            const tabBars = shell.mainAreaTabBars;
            const currentTabBar = shell.currentTabBar;
            if (currentTabBar) {
                const currentColumn = tabBars.indexOf(currentTabBar);
                if (currentColumn > -1) {
                    // +2 because conversion from 0-based to 1-based index and increase of 1
                    viewColumn = currentColumn + 2;
                }
            }
        }
        if (viewColumn === undefined || viewColumn === -1) {
            /* active group -> skip (default behaviour) */
            widgetOptions = undefined;
        }
        else if (viewColumn > 0 && shell.mainAreaTabBars.length > 0) {
            const tabBars = shell.mainAreaTabBars;
            if (viewColumn <= tabBars.length) {
                // convert to zero-based index
                const tabBar = tabBars[viewColumn - 1];
                if (tabBar?.currentTitle) {
                    widgetOptions = { ref: tabBar.currentTitle.owner };
                }
            }
            else {
                const tabBar = tabBars[tabBars.length - 1];
                if (tabBar?.currentTitle) {
                    widgetOptions.ref = tabBar.currentTitle.owner;
                }
            }
        }
        return {
            selection: range,
            mode: options.preserveFocus ? 'reveal' : 'activate',
            preview: options.preview,
            widgetOptions
        };
    }
}
exports.DocumentsMainImpl = DocumentsMainImpl;
