

import { NativeModules } from 'react-native';

interface SiwcAccount {
    email?: string;
    name?: string;
}

interface SiwcSignInResult {
    authorized: boolean;
    account: SiwcAccount;
    scopes: string[];
}

interface SiwcConnectionStatus {
    connected: boolean;
    account?: SiwcAccount;
    scopes?: string[];
}

interface SiwcPromptResult {
    text: string;
}

export interface SiwcModel {
    slug: string;
    displayName: string;
}

export const DEFAULT_SIWC_MODEL = 'gpt-6.2-sol';

interface SiwcNativeModule {
    signIn(): Promise<SiwcSignInResult>;
    signOut(): Promise<void>;
    getConnectionStatus(): Promise<SiwcConnectionStatus>;
    getAvailableModels(): Promise<SiwcModel[]>;
    sendPrompt(prompt: string, model: string): Promise<SiwcPromptResult>;
}

interface SiwcRefreshDiagnostics {
    connected: boolean;
    credentialGeneration: number;
    expiresInMs?: number;
    earliestRefreshInMs?: number;
    expiryOverrideActive?: boolean;
    earliestRefreshBypassActive?: boolean;
    events: Array<Record<string, string | number | boolean>>;
}

interface SiwcDebugNativeModule {
    setExpiryOverrideForTesting(secondsFromNow: number, bypassEarliestRefreshAt: boolean): Promise<SiwcRefreshDiagnostics>;
    resetExpiryOverrideForTesting(): Promise<void>;
    getDiagnostics(): Promise<SiwcRefreshDiagnostics>;
}

const nativeModule = NativeModules.SiwcModule as
    SiwcNativeModule;
const siwcDebugModule = NativeModules.SiwcDebugModule as
    SiwcDebugNativeModule | undefined;

export const SiwcService = {
    signIn: () => nativeModule.signIn(),

    signOut: () => nativeModule.signOut(),

    getConnectionStatus: () =>
        nativeModule.getConnectionStatus(),

    getAvailableModels: () =>
        nativeModule.getAvailableModels(),

    sendPrompt: (prompt: string, model = DEFAULT_SIWC_MODEL) =>
        nativeModule.sendPrompt(prompt, model)
};


export async function SiwcTest(options: { refreshScenario?: boolean; bypassEarliestRefreshAt?: boolean } = {}) {
    if (options.refreshScenario) {
        return SiwcRefreshTest(options.bypassEarliestRefreshAt ?? false);
    }
    try {
        let status = await SiwcService.getConnectionStatus();

        console.log(
            'Initial status:',
            JSON.stringify(status, null, 2)
        );

        if (!status.connected) {
            console.log('Not connected. Starting sign-in...');
            await SiwcService.signIn();

            status = await SiwcService.getConnectionStatus();
        } else {
            console.log('Restored existing SIWC session.');
        }

        console.log(
            'Final status:',
            JSON.stringify(status, null, 2)
        );

        const models = await SiwcService.getAvailableModels();

        console.log(
            'Available models:',
            JSON.stringify(models, null, 2)
        );

        const result = await SiwcService.sendPrompt(
            'What does "look forward to" mean?',
            'gpt-6-luna'
        );

        console.log('LLM answer:', result.text);

    } catch (e: any) {
        console.log('Error:', e?.message, e?.code);
    }
}

/** Manual, debug-build-only refresh exercise. Does not sign in or sign out. */
export async function SiwcRefreshTest(bypassEarliestRefreshAt = false) {
    if (!siwcDebugModule) {
        throw new Error('SIWC refresh diagnostics are available only in an Android debug build.');
    }
    const status = await SiwcService.getConnectionStatus();
    if (!status.connected) {
        throw new Error('SIWC is not connected. Sign in first, then run dbg.testSiwcRefresh().');
    }

    const before = await siwcDebugModule.getDiagnostics();
    const firstEvent = before.events.length;
    console.log('SIWC refresh test: connected; generation', before.credentialGeneration);
    await siwcDebugModule.setExpiryOverrideForTesting(30, bypassEarliestRefreshAt);
    console.log('SIWC refresh test: in-memory expiry moved to 30 seconds; earliest-refresh bypass:', bypassEarliestRefreshAt);

    try {
        const models = await SiwcService.getAvailableModels();
        const afterModels = await siwcDebugModule.getDiagnostics();
        const modelEvents = afterModels.events.slice(firstEvent);
        const refreshSucceeded = modelEvents.some(event => event.event === 'refresh_succeeded');
        const persistenceSucceeded = modelEvents.some(event =>
            event.event === 'credentials_persistence' && event.succeeded === true);
        const newGeneration = afterModels.credentialGeneration > before.credentialGeneration;
        if (!refreshSucceeded || !persistenceSucceeded || !newGeneration) {
            const decision = modelEvents.find(event => event.event === 'api_refresh_decision');
            throw new Error(
                `Refresh was not confirmed (required=${String(decision?.refresh_required)}, ` +
                `permitted=${String(decision?.refresh_permitted)}). Check earliest_refresh_at or run ` +
                '`dbg.testSiwcRefresh(true)` to explicitly bypass it for this debug test.',
            );
        }
        const modelsUsedNewGeneration = modelEvents.some(event =>
            event.event === 'api_request' && event.operation === 'models' &&
            event.credential_generation === afterModels.credentialGeneration);
        if (!modelsUsedNewGeneration) {
            throw new Error('The models request was not recorded with the refreshed credential generation.');
        }
        console.log('SIWC refresh test: refresh saved; models returned', models.length,
            'items using generation', afterModels.credentialGeneration);

        const refreshCountAfterModels = modelEvents.filter(event => event.event === 'refresh_succeeded').length;
        await SiwcService.sendPrompt('Reply with the single word OK.', 'gpt-6-luna');
        const afterPrompt = await siwcDebugModule.getDiagnostics();
        const promptEvents = afterPrompt.events.slice(firstEvent);
        const refreshCountAfterPrompt = promptEvents.filter(event => event.event === 'refresh_succeeded').length;
        const promptUsedNewGeneration = promptEvents.some(event =>
            event.event === 'api_request' && event.operation === 'responses' &&
            event.credential_generation === afterModels.credentialGeneration);
        if (refreshCountAfterPrompt !== refreshCountAfterModels || !promptUsedNewGeneration) {
            throw new Error('The prompt did not complete on the refreshed generation without another refresh.');
        }
        console.log('SIWC refresh test: prompt succeeded without another refresh; generation',
            afterPrompt.credentialGeneration);
        return afterPrompt;
    } finally {
        await siwcDebugModule.resetExpiryOverrideForTesting();
    }
}



