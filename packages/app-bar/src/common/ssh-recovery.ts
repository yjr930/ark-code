export const sshRecoveryPath = '/services/arkcode/ssh-recovery';
export const SshRecovery = Symbol('SshRecovery');

export type RecoveryAction = 'status' | 'auto' | 'retry' | 'pause' | 'online' | 'restored';

export interface RecoveryState {
    phase: 'connected' | 'waiting' | 'connecting' | 'paused' | 'authentication' | 'failed' | 'closed';
    attempt: number;
    retryAt?: number;
    name: string;
}

export interface SshRecovery {
    recover(port: number, action: RecoveryAction): Promise<RecoveryState | undefined>;
}
