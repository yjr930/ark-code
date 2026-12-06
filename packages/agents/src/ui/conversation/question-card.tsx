import * as React from 'react';
import type { QuestionAnswer, QuestionGroupState } from '../../common/questions';
import { AgentsIcon } from '../icons';

const reasonLabels: Record<string, string> = {
    dismissed: 'The user dismissed the question',
    user_prompt: 'The user sent a new message instead',
    aborted: 'The run was stopped',
    superseded: 'Replaced by a newer question',
    deleted: 'The session was deleted',
    rollback: 'The conversation was rolled back'
};

interface Draft {
    selected: string[];
    custom: string;
}

export interface QuestionCardProps {
    group: QuestionGroupState;
    busy: boolean;
    onSubmit: (answers: QuestionAnswer[]) => void;
    onDismiss: () => void;
}

export function QuestionCard(props: QuestionCardProps): React.ReactElement {
    const { group, busy } = props;
    const [drafts, setDrafts] = React.useState<Record<number, Draft>>({});
    const pending = group.status === 'pending';
    const draftFor = (index: number): Draft => drafts[index] || { selected: [], custom: '' };
    const update = (index: number, patch: Partial<Draft>) => setDrafts(current => ({ ...current, [index]: { ...draftFor(index), ...patch } }));
    const toggle = (index: number, label: string, multiSelect: boolean) => {
        const draft = draftFor(index);
        if (multiSelect) {
            update(index, { selected: draft.selected.includes(label) ? draft.selected.filter(item => item !== label) : [...draft.selected, label] });
        } else {
            update(index, { selected: draft.selected.includes(label) ? [] : [label] });
        }
    };
    const answers: QuestionAnswer[] = group.questions.map((question, index) => ({
        index,
        selected: draftFor(index).selected,
        custom: question.allowCustom ? draftFor(index).custom.trim() : ''
    }));
    const answeredCount = answers.filter(answer => answer.selected.length > 0 || answer.custom).length;
    const stateLabel = group.status === 'pending' ? 'Waiting' : group.status === 'answered' ? 'Answered' : 'Unanswered';
    return <article className={`arkcode-agents-question-card ${group.status}`} data-question-tool-call={group.toolCallId}>
        <header className="arkcode-agents-question-header">
            <span className="arkcode-agents-question-icon"><AgentsIcon name="question" size={15} /></span>
            <div className="arkcode-agents-question-title">
                <strong>{group.token ? `${group.token} · Question` : 'Question'}</strong>
                <span>{group.mode === 'background' ? 'Answer when you have time' : 'Answer to continue'}</span>
            </div>
            <span className={`arkcode-agents-question-state ${group.status}`}>{stateLabel}</span>
        </header>
        {pending
            ? <div className="arkcode-agents-question-body">{group.questions.map((question, index) => {
                const draft = draftFor(index);
                return <section className="arkcode-agents-question-item" key={index}>
                    {question.header && <h4>{question.header}</h4>}
                    <div className="arkcode-agents-question-item-title">
                        <span className="arkcode-agents-question-index" aria-hidden="true">{index + 1}</span>
                        <p>{question.question}</p>
                    </div>
                    <div className="arkcode-agents-question-options" role="group" aria-label={question.header || question.question}>
                        {question.options.map(option => {
                            const selected = draft.selected.includes(option.label);
                            return <button
                                type="button"
                                className={`arkcode-agents-question-option ${selected ? 'selected' : ''}`}
                                aria-pressed={selected}
                                disabled={busy}
                                onClick={() => toggle(index, option.label, question.multiSelect)}
                                key={option.label}
                            >
                                <span className="arkcode-agents-question-option-mark">{selected && <AgentsIcon name="check" size={11} />}</span>
                                <span className="arkcode-agents-question-option-copy">
                                    <strong>{option.label}</strong>
                                    {option.description && <small>{option.description}</small>}
                                </span>
                            </button>;
                        })}
                    </div>
                    {question.allowCustom && <label className="arkcode-agents-question-custom">
                        <input
                            value={draft.custom}
                            placeholder="Add your own answer"
                            aria-label={question.header || `Answer for question ${index + 1}`}
                            disabled={busy}
                            onChange={event => update(index, { custom: event.target.value })}
                        />
                    </label>}
                </section>;
            })}</div>
            : <div className="arkcode-agents-question-body settled">{group.questions.map((question, index) => {
                const answer = group.answers.find(item => item.index === index);
                const parts = [...(answer?.selected || [])];
                if (answer?.custom) parts.push(answer.custom);
                return <section className="arkcode-agents-question-item settled" key={index}>
                    {question.header && <h4>{question.header}</h4>}
                    <div className="arkcode-agents-question-item-title">
                        <span className="arkcode-agents-question-index" aria-hidden="true">{index + 1}</span>
                        <p>{question.question}</p>
                    </div>
                    <div className="arkcode-agents-question-answer">{group.status === 'unanswered' ? reasonLabels[group.reason || ''] || reasonLabels.dismissed : parts.length ? parts.join(' · ') : 'No option selected'}</div>
                </section>;
            })}</div>}
        {pending && <div className="arkcode-agents-question-actions">
            <span className={`arkcode-agents-question-progress ${answeredCount === group.questions.length ? 'complete' : ''}`} aria-live="polite">{answeredCount} of {group.questions.length} answered</span>
            <div className="arkcode-agents-question-buttons">
                <button type="button" className="arkcode-agents-secondary-button" disabled={busy} onClick={props.onDismiss}>Unanswered</button>
                <button type="button" className="arkcode-agents-primary-button" disabled={busy || answeredCount === 0} onClick={() => props.onSubmit(answers)}>{busy ? 'Sending' : 'Submit answers'}</button>
            </div>
        </div>}
    </article>;
}
