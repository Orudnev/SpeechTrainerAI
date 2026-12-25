import React, { useContext, useEffect, useRef, useState } from 'react';
import {
    View,
    Text,
    StyleSheet,
    useWindowDimensions,
    ScrollView,
    Alert,
} from 'react-native';
import Toolbar from './Toolbar';
import { Appbar, Button, Switch, TextInput, SegmentedButtons } from 'react-native-paper';
import {
    getAppSettingValue,
    loadAppSettingsFromDb,
    setAppSettingValue,
} from '../db/settings';
import {AppContext} from '../application/AppReactContext';
import type {SharedTaskSnapshot} from '../application/AppContext';
import { initSpeechDb } from '../db/speechDb';
import { synchCloudToLocal, synchLocalToCloud } from '../debug/debugCommands';

export function Settings({onContinue}: {onContinue?: () => void} = {}) {
    const app = useContext(AppContext);
    const directionChangeInFlight = useRef(false);
    const [taskSnapshot, setTaskSnapshot] = useState<SharedTaskSnapshot | null>(
        () => app?.taskState.getTaskSnapshot() ?? null,
    );
    const screenSize = useWindowDimensions();
    const [hasData, setHasData] = useState(Boolean(onContinue));
    const [, setSettingsVersion] = useState(0);
    const [commandStage, setCommandStage] = useState<'idle' | 'processing'>('idle');
    const [asrModelType, setAsrModelType] = useState(getAppSettingValue('asrModelType'));
    const [openAiApiKeyDraft, setOpenAiApiKeyDraft] = useState(getAppSettingValue('openAiApiKey'));
    const [rowsCloudDataSourceDraft, setRowsCloudDataSourceDraft] = useState(getAppSettingValue('rowsCloudDataSource'));
    useEffect(() => {
        const taskState = app?.taskState;
        if (!taskState) {
            setTaskSnapshot(null);
            return;
        }

        const unsubscribe = taskState.subscribeTask(setTaskSnapshot);
        // Subscribe first so a snapshot published between render and this effect is not missed.
        setTaskSnapshot(taskState.getTaskSnapshot());
        return unsubscribe;
    }, [app?.taskState]);

    useEffect(() => {
        if (onContinue) return;
        async function load() {
            await initSpeechDb();
            await loadAppSettingsFromDb();
            setOpenAiApiKeyDraft(getAppSettingValue('openAiApiKey'));
            setRowsCloudDataSourceDraft(getAppSettingValue('rowsCloudDataSource'));
            setHasData(true);
            setSettingsVersion(prev => prev + 1);
        }

        load();
    }, []);

    const fullAccess = getAppSettingValue('fullAccess');

    return (
        <View style={[styles.settingsRoot, { width: screenSize.width }]}>
            {!hasData && <Text>Loading settings...</Text>}

            {hasData && (
                <>
                    <Toolbar>
                        <Appbar.Action icon="cog-outline" disabled />
                    </Toolbar>
                    <ScrollView contentContainerStyle={styles.content}>
                        <View style={styles.labelWithControl}>
                            <Text style={[styles.label, onContinue && styles.startupLabel]}>ASR engine</Text>
                            <SegmentedButtons
                                style={{ width: 300 }}
                                value={asrModelType}
                                onValueChange={(newValue) => {
                                    if (newValue !== 'vosk' && newValue !== 'openai' && newValue !== 'android') {
                                        return;
                                    }
                                    void setAppSettingValue('asrModelType', newValue).then(() => {
                                        setAsrModelType(newValue);
                                    }).catch(error => {
                                        console.warn('Failed to update ASR engine setting', error);
                                    });
                                }}
                                buttons={[
                                    {
                                        value: 'vosk',
                                        label: 'Vosk',
                                    },
                                    {
                                        value: 'openai',
                                        label: 'OpenAI',
                                    },
                                    {
                                        value: 'android',
                                        label: 'Android',
                                    },
                                ]}
                            />
                        </View>
                        {asrModelType === 'openai' && (
                            <>
                                <Text style={[styles.sectionTitle, onContinue && styles.startupLabel]}>OpenAI API key</Text>
                                <TextInput
                                    mode="outlined"
                                    value={openAiApiKeyDraft}
                                    onChangeText={text => {
                                        setOpenAiApiKeyDraft(text);
                                        void setAppSettingValue('openAiApiKey', text).catch(error => {
                                            console.warn('Failed to update API key setting', error);
                                        });
                                    }}
                                    placeholder="sk-..."
                                    autoCapitalize="none"
                                    autoCorrect={false}
                                    secureTextEntry
                                />
                            </>
                        )}
                        {onContinue && (
                            <Button mode="contained" onPress={onContinue}>Save and continue</Button>
                        )}
                        {!onContinue && <View style={styles.rowBetween}>
                            <Text style={styles.label}>reverseMode</Text>
                            {taskSnapshot && <Switch
                                    value={taskSnapshot.reverseMode}
                                    disabled={directionChangeInFlight.current}
                                    onValueChange={value => {
                                        if (directionChangeInFlight.current || !app) return;
                                        directionChangeInFlight.current = true;
                                        setSettingsVersion(prev => prev + 1);
                                        void app.setTrainingDirection.execute(value).then(result => {
                                            if (result.status === 'persisted-publication-failed') {
                                                console.warn('Training direction persisted but could not be published', result.error);
                                                return;
                                            }
                                            if (result.status === 'not-ready') {
                                                console.warn('Training direction cannot change before task state is loaded');
                                                return;
                                            }
                                        }).catch(error => {
                                            console.warn('Failed to persist training direction', error);
                                        }).finally(() => {
                                            directionChangeInFlight.current = false;
                                            setSettingsVersion(prev => prev + 1);
                                        });
                                    }}
                                />}
                        </View>}

                        {!onContinue && fullAccess && (
                            <>
                                <Text style={styles.sectionTitle}>rowsCloudDataSource</Text>
                                <TextInput
                                    mode="outlined"
                                    value={rowsCloudDataSourceDraft}
                                    onChangeText={text => {
                                        setRowsCloudDataSourceDraft(text);
                                        void setAppSettingValue('rowsCloudDataSource', text).catch(error => {
                                            console.warn('Failed to update cloud source setting', error);
                                        });
                                    }}
                                    placeholder="https://example.com/source.json"
                                />

                                <View style={styles.actionsRow}>
                                    <Button mode="contained-tonal" onPress={async () => {
                                        setCommandStage('processing');
                                        try {
                                            await synchCloudToLocal();
                                            Alert.alert('Success', 'Data from the Cloud synchonized to local database');
                                        } catch (err: any) {
                                            Alert.alert('Error', `Failed to upload data to cloud: ${err.message}`);
                                            return;
                                        }
                                        finally {
                                            setCommandStage('idle');
                                        }
                                    }}>
                                        {commandStage === 'idle' ? 'Synchronize Local db from Cloud' : '.........  processing  ...........'}
                                    </Button>
                                    <Button mode="contained-tonal" onPress={async () => {
                                        setCommandStage('processing');
                                        try {
                                            await synchLocalToCloud();
                                            Alert.alert('Success', 'Data uploaded to cloud successfully');
                                        } catch (err: any) {
                                            Alert.alert('Error', `Failed to upload data to cloud: ${err.message}`);
                                            return;
                                        }
                                        finally {
                                            setCommandStage('idle');
                                        }

                                    }}>
                                        {commandStage === 'idle' ? 'Upload Local db to Cloud' : '.........  processing  ...........'}
                                    </Button>
                                </View>
                            </>
                        )}
                    </ScrollView>
                </>
            )}
        </View>
    );
}

// ============================================================
const styles = StyleSheet.create({
    settingsRoot: {
        flex: 1,
    },
    content: {
        paddingLeft: 20,
        paddingRight: 20,
        paddingBottom: 20,
        gap: 14,
    },
    rowBetween: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
    },
    labelWithControl: {
        flexDirection: 'column',
        alignItems: 'flex-start',
        gap: 8,
    },
    label: {
        fontSize: 18,
    },
    startupLabel: {
        color: '#fff',
    },
    sectionTitle: {
        fontSize: 16,
        fontWeight: '600',
    },
    actionsRow: {
        marginTop: 8,
        flexDirection: 'row',
        gap: 10,
        flexWrap: 'wrap',
    },
});
