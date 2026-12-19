import { inject, injectable } from '@theia/core/shared/inversify';
import type {
    AgentServiceConnectInput,
    AgentServiceConnectionService,
    AgentServiceStatus
} from '../../common/agent-service-api';
import { AgentServiceConnection } from './connection';

/**
 * RPC endpoint behind the IDE service commands.
 *
 * The connection singleton owns the state; this service only exposes it to the frontend
 * and never throws for an expected service state.
 */
@injectable()
export class AgentServiceConnectionServiceImpl implements AgentServiceConnectionService {

    constructor(
        @inject(AgentServiceConnection) protected readonly connection: AgentServiceConnection
    ) { }

    getStatus(force?: boolean): Promise<AgentServiceStatus> {
        return this.connection.getStatus(force === true);
    }

    connect(input: AgentServiceConnectInput): Promise<AgentServiceStatus> {
        return this.connection.connect(input);
    }

    disconnect(): Promise<AgentServiceStatus> {
        return this.connection.disconnect();
    }

    start(): Promise<AgentServiceStatus> {
        return this.connection.start();
    }

    restart(): Promise<AgentServiceStatus> {
        return this.connection.restart();
    }

    stop(): Promise<AgentServiceStatus> {
        return this.connection.stop();
    }
}
