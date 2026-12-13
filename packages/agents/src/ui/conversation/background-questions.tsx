import * as React from 'react';
import type { QuestionAnswer, QuestionGroupState } from '../../common/questions';
import { AgentsIcon } from '../icons';
import { QuestionCard } from './question-card';

export interface BackgroundQuestionsProps {
    /** Background question groups that still wait for an answer. */
    groups: QuestionGroupState[];
    /** Group whose answer or dismissal is in flight. */
    busyId?: string;
    onAnswer: (toolCallId: string, answers: QuestionAnswer[]) => void;
    onDismiss: (toolCallId: string) => void;
    /** Dismisses every open group at once; the returned promise settles when the batch ends. */
    onCloseAll: () => Promise<void>;
}

/**
 * Background questions stay reachable above the composer instead of scrolling away with their
 * tool call. The panel is collapsed by default and shares the handlers of the tool-position cards.
 */
export function BackgroundQuestions(props: BackgroundQuestionsProps): React.ReactElement | null {
    const { groups, busyId } = props;
    const [expanded, setExpanded] = React.useState(false);
    // `Close all` holds every card, so a card cannot submit while the batch runs.
    const [closingAll, setClosingAll] = React.useState(false);

    if (groups.length === 0) return null;
    const closeAll = (): void => {
        if (closingAll) return;
        setClosingAll(true);
        void props.onCloseAll().finally(() => setClosingAll(false));
    };
    const first = groups[0];
    const firstQuestion = first.questions[0];
    const preview = firstQuestion ? `${first.token ? `${first.token} · ` : ''}${firstQuestion.header || firstQuestion.question}` : '';
    return <section className={`arkcode-agents-composer-questions ${expanded ? 'expanded' : 'collapsed'}`} aria-label="Open questions">
        <div className="arkcode-agents-composer-questions-head">
            <button
                type="button"
                className="arkcode-agents-composer-questions-toggle"
                aria-expanded={expanded}
                title={expanded ? 'Collapse questions' : 'Expand questions'}
                onClick={() => setExpanded(value => !value)}
            >
                <AgentsIcon name="question" size={14} />
                <strong>Questions</strong>
                <span>{groups.length === 1 ? '1 open' : `${groups.length} open`}</span>
                {!expanded && preview && <span className="arkcode-agents-composer-questions-preview">{preview}</span>}
                <AgentsIcon name={expanded ? 'chevron-up' : 'chevron-down'} size={14} />
            </button>
            <button type="button" className="arkcode-agents-composer-questions-close" disabled={closingAll || Boolean(busyId)} onClick={closeAll}>Close all</button>
        </div>
        {expanded && <div className="arkcode-agents-composer-question-list">
            {groups.map(group => <QuestionCard
                group={group}
                busy={closingAll || busyId === group.toolCallId}
                onSubmit={answers => props.onAnswer(group.toolCallId, answers)}
                onDismiss={() => props.onDismiss(group.toolCallId)}
                key={group.toolCallId}
            />)}
        </div>}
    </section>;
}
