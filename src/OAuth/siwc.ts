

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



