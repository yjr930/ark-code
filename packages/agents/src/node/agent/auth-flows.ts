import { randomUUID } from 'node:crypto';
import type { SubscriptionAuthEvent, SubscriptionAuthFlow } from '../../common/agents-types';

type PromptInput = { signal?: AbortSignal } & (
    | { type: 'text' | 'secret' | 'manual_code'; message: string; placeholder?: string }
    | { type: 'select'; message: string; options: readonly { id: string; label: string; description?: string }[] }
);

type EventInput =
    | { type: 'info'; message: string; links?: readonly { url: string; label?: string }[] }
    | { type: 'auth_url'; url: string; instructions?: string }
    | { type: 'device_code'; userCode: string; verificationUri: string; expiresInSeconds?: number }
    | { type: 'progress'; message: string };

export interface AuthFlowInteraction {
    signal: AbortSignal;
    prompt(prompt: PromptInput): Promise<string>;
    notify(event: EventInput): void;
}

interface Flow {
    id: string;
    providerId: string;
    status: SubscriptionAuthFlow['status'];
    events: SubscriptionAuthEvent[];
    prompt?: NonNullable<SubscriptionAuthFlow['prompt']>;
    error?: string;
    controller: AbortController;
    answer?: { promptId: string; resolve: (value: string) => void; reject: (error: Error) => void };
}

function toEvent(event: EventInput, id: number): SubscriptionAuthEvent {
    return { ...event, id } as SubscriptionAuthEvent;
}

/**
 * Subscription login flows. Every state change is reported through `onChange` so the runtime can
 * forward an `auth` frame without polling.
 */
export class AuthFlowService {
    private readonly flows = new Map<string, Flow>();

    constructor(
        private readonly runner: (providerId: string, interaction: AuthFlowInteraction) => Promise<void>,
        private readonly onChange: (flow: SubscriptionAuthFlow) => void = () => undefined
    ) {}

    start(providerId: string): SubscriptionAuthFlow {
        for (const existing of this.flows.values()) {
            if (existing.providerId === providerId && existing.status === 'pending') {
                this.cancelFlow(existing);
            }
        }
        const id = randomUUID();
        const controller = new AbortController();
        const flow: Flow = { id, providerId, status: 'pending', events: [], controller };
        this.flows.set(id, flow);
        const interaction: AuthFlowInteraction = {
            signal: controller.signal,
            notify: (event) => {
                if (flow.status !== 'pending') {
                    return;
                }
                flow.events.push(toEvent(event, flow.events.length + 1));
                if (flow.events.length > 50) {
                    flow.events.splice(0, flow.events.length - 50);
                }
                this.onChange(this.view(flow));
            },
            prompt: (prompt) => {
                if (flow.status !== 'pending' || controller.signal.aborted) {
                    return Promise.reject(new Error('Login cancelled'));
                }
                if (flow.answer) {
                    flow.answer.reject(new Error('Login prompt replaced'));
                }
                const promptId = randomUUID();
                flow.prompt = {
                    id: promptId,
                    type: prompt.type,
                    message: prompt.message,
                    ...('placeholder' in prompt && prompt.placeholder ? { placeholder: prompt.placeholder } : {}),
                    ...(prompt.type === 'select' ? { options: prompt.options.map((option) => ({ ...option })) } : {})
                };
                this.onChange(this.view(flow));
                return new Promise<string>((resolve, reject) => {
                    flow.answer = {
                        promptId,
                        resolve: (value) => {
                            flow.prompt = undefined;
                            flow.answer = undefined;
                            resolve(value);
                        },
                        reject: (error) => {
                            flow.prompt = undefined;
                            flow.answer = undefined;
                            reject(error);
                        }
                    };
                    prompt.signal?.addEventListener(
                        'abort',
                        () => {
                            if (flow.answer?.promptId === promptId) {
                                flow.answer.reject(new Error('Login prompt completed elsewhere'));
                            }
                        },
                        { once: true }
                    );
                });
            }
        };
        void this.runner(providerId, interaction)
            .then(() => {
                if (flow.status !== 'pending') {
                    return;
                }
                flow.status = 'success';
                flow.prompt = undefined;
                flow.answer = undefined;
                this.onChange(this.view(flow));
            })
            .catch((error: unknown) => {
                if (flow.status !== 'pending') {
                    return;
                }
                flow.status = controller.signal.aborted ? 'cancelled' : 'error';
                flow.error = error instanceof Error ? error.message : 'Subscription login failed';
                flow.prompt = undefined;
                flow.answer = undefined;
                this.onChange(this.view(flow));
            });
        return this.view(flow);
    }

    get(id: string): SubscriptionAuthFlow {
        const flow = this.flows.get(id);
        if (!flow) {
            throw new Error('Unknown subscription login');
        }
        return this.view(flow);
    }

    answer(id: string, promptId: string, value: string): SubscriptionAuthFlow {
        const flow = this.flows.get(id);
        if (!flow) {
            throw new Error('Unknown subscription login');
        }
        if (flow.status !== 'pending' || !flow.answer || flow.answer.promptId !== promptId) {
            throw new Error('Subscription login prompt is no longer active');
        }
        if (typeof value !== 'string' || !value.trim()) {
            throw new Error('A response is required');
        }
        flow.answer.resolve(value.trim());
        return this.view(flow);
    }

    cancel(id: string): void {
        const flow = this.flows.get(id);
        if (!flow) {
            throw new Error('Unknown subscription login');
        }
        this.cancelFlow(flow);
    }

    cancelAll(): void {
        for (const flow of this.flows.values()) {
            this.cancelFlow(flow);
        }
    }

    private cancelFlow(flow: Flow): void {
        if (flow.status !== 'pending') {
            return;
        }
        flow.status = 'cancelled';
        flow.answer?.reject(new Error('Login cancelled'));
        flow.controller.abort();
        flow.prompt = undefined;
        this.onChange(this.view(flow));
    }

    private view(flow: Flow): SubscriptionAuthFlow {
        return {
            id: flow.id,
            providerId: flow.providerId,
            status: flow.status,
            events: flow.events.map((event) => ({ ...event })),
            ...(flow.prompt ? { prompt: { ...flow.prompt, options: flow.prompt.options?.map((option) => ({ ...option })) } } : {}),
            ...(flow.error ? { error: flow.error } : {})
        };
    }
}
