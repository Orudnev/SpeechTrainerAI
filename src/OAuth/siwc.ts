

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

const nativeModule = NativeModules.SiwcModule as
    SiwcNativeModule;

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


export async function SiwcTest() {
    console.log('SiwcTest started');

    try {
        const auth = await SiwcService.signIn();
        console.log('Auth:', JSON.stringify(auth, null, 2));

        const status = await SiwcService.getConnectionStatus();
        console.log('Status:', JSON.stringify(status, null, 2));

        console.log('Requesting available models...');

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
        console.log('SiwcTest error message:', e?.message);
        console.log('SiwcTest error code:', e?.code);
        console.log('SiwcTest error object:', e);
    } finally {
        await SiwcService.signOut();
        console.log('Signed out');
    }
}



