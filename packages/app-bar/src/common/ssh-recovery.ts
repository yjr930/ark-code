export const sshRecoveryPath = '/services/arkcode/ssh-recovery';
export const SshRecovery = Symbol('SshRecovery');

export type RecoveryAction = 'status' | 'auto' | 'retry' | 'pause' | 'online' | 'restored';

export interface RecoveryState {
    phase: 'connected' | 'waiting' | 'connecting' | 'paused' | 'authentication' | 'failed' | 'closed';
    attempt: number;
    retryAt?: number;
    name: string;
}

export type SshHost = { host: string; user: string };
export const maxRecentDirectories = 20;
export type SshSession = { directories: string[]; active?: string; recent?: string[] };

export interface SshRecovery {
    recentHosts(): Promise<SshHost[]>;
    readSession(port: number): Promise<SshSession | undefined>;
    saveSession(port: number, session: SshSession): Promise<void>;
    recover(port: number, action: RecoveryAction): Promise<RecoveryState | undefined>;
}
