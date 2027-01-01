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
import type {MssIntervalTable} from '../db/settings';
import {AppContext} from '../application/AppReactContext';
import type {SharedTaskSnapshot} from '../application/AppContext';
import { initSpeechDb } from '../db/speechDb';

const MS_PER_SECOND = 1000;

function readMinimumRepeatIntervalSeconds() {
    return String(getAppSettingValue('minimumRepeatIntervalMs') / MS_PER_SECOND);
}

export function Settings({onContinue}: {onContinue?: () => void} = {}) {
    const app = useContext(AppContext);
    const directionChangeInFlight = useRef(false);
    const [taskSnapshot, setTaskSnapshot] = useState<SharedTaskSnapshot | null>(
        () => app?.taskState.getTaskSnapshot() ?? null,
    );
    const screenSize = useWindowDimensions();
    const [hasData, setHasData] = useState(Boolean(onContinue));
    const [, setSettingsVersion] = useState(0);
    const [asrModelType, setAsrModelType] = useState(getAppSettingValue('asrModelType'));
    const [openAiApiKeyDraft, setOpenAiApiKeyDraft] = useState(getAppSettingValue('openAiApiKey'));
    const [rowsCloudDataSourceDraft, setRowsCloudDataSourceDraft] = useState(getAppSettingValue('rowsCloudDataSource'));
    const [automaticDifficultyAdjustmentEnabled, setAutomaticDifficultyAdjustmentEnabled] = useState(
        getAppSettingValue('automaticDifficultyAdjustmentEnabled'),
    );
    const [minimumRepeatIntervalSecondsDraft, setMinimumRepeatIntervalSecondsDraft] = useState(
        readMinimumRepeatIntervalSeconds,
    );
    const editedMssRow = useRef<number | null>(null);
    const [mssIntervalTableDraft, setMssIntervalTableDraft] = useState<MssIntervalTable>(
        () => getAppSettingValue('mssIntervalTable'),
    );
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
            setAutomaticDifficultyAdjustmentEnabled(getAppSettingValue('automaticDifficultyAdjustmentEnabled'));
            setMinimumRepeatIntervalSecondsDraft(readMinimumRepeatIntervalSeconds());
            setMssIntervalTableDraft(getAppSettingValue('mssIntervalTable'));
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
                        {!onContinue && (
                            <>
                                <View style={styles.rowBetween}>
                                    <Text style={styles.label}>Automatic Difficulty adjustment</Text>
                                    <Switch
                                        value={automaticDifficultyAdjustmentEnabled}
                                        onValueChange={value => {
                                            void setAppSettingValue('automaticDifficultyAdjustmentEnabled', value)
                                                .then(() => setAutomaticDifficultyAdjustmentEnabled(value))
                                                .catch(error => console.warn('Failed to update automatic Difficulty setting', error));
                                        }}
                                    />
                                </View>
                                <Text style={styles.sectionTitle}>Difficulty 1 MSS intervals (days)</Text>
                                {mssIntervalTableDraft.map((range, index) => (
                                    <View key={range.minMss} style={styles.intervalRow}>
                                        <Text style={styles.intervalLabel}>
                                            MSS {range.minMss}–{range.maxMss}
                                        </Text>
                                        <TextInput
                                            mode="outlined"
                                            dense
                                            style={styles.intervalInput}
                                            value={String(range.intervalDays)}
                                            keyboardType="numeric"
                                            onChangeText={text => {
                                                editedMssRow.current = index;
                                                setMssIntervalTableDraft(current =>
                                                    current.map((row, rowIndex) => rowIndex === index
                                                        ? {...row, intervalDays: text === '' ? 0 : Number(text)}
                                                        : row),
                                                );
                                            }}
                                            onBlur={() => {
                                                if (editedMssRow.current !== index) return;
                                                editedMssRow.current = null;
                                                const candidate = mssIntervalTableDraft;
                                                const valid = candidate.length === 5 && candidate.every(row =>
                                                    Number.isSafeInteger(row.intervalDays) &&
                                                    row.intervalDays > 0 &&
                                                    Number.isSafeInteger(row.intervalDays * 86_400_000),
                                                );
                                                if (!valid) {
                                                    setMssIntervalTableDraft(getAppSettingValue('mssIntervalTable'));
                                                    Alert.alert('Invalid MSS interval', 'Each interval must be a positive whole number of days.');
                                                    return;
                                                }
                                                void setAppSettingValue('mssIntervalTable', candidate).catch(error => {
                                                    console.warn('Failed to update MSS interval table', error);
                                                    setMssIntervalTableDraft(getAppSettingValue('mssIntervalTable'));
                                                });
                                            }}
                                        />
                                    </View>
                                ))}
                                <Text style={styles.sectionTitle}>Minimum repeat interval (seconds)</Text>
                                <TextInput
                                    mode="outlined"
                                    accessibilityLabel="Minimum repeat interval (seconds)"
                                    value={minimumRepeatIntervalSecondsDraft}
                                    keyboardType="numeric"
                                    onChangeText={setMinimumRepeatIntervalSecondsDraft}
                                    onBlur={() => {
                                        const seconds = Number(minimumRepeatIntervalSecondsDraft);
                                        const intervalMs = seconds * MS_PER_SECOND;
                                        if (!Number.isSafeInteger(seconds) || seconds <= 0 ||
                                            !Number.isSafeInteger(intervalMs)) {
                                            setMinimumRepeatIntervalSecondsDraft(readMinimumRepeatIntervalSeconds());
                                            Alert.alert('Invalid interval', 'Enter a positive whole number of seconds.');
                                            return;
                                        }
                                        void setAppSettingValue('minimumRepeatIntervalMs', intervalMs)
                                            .catch(error => {
                                                console.warn('Failed to update minimum repeat interval', error);
                                                setMinimumRepeatIntervalSecondsDraft(readMinimumRepeatIntervalSeconds());
                                            });
                                    }}
                                />
                            </>
                        )}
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
                                    <Button disabled>Synchronize Local DB from Cloud (temporarily unavailable)</Button>
                                    <Button disabled>Upload Local DB to Cloud (temporarily unavailable)</Button>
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
    intervalRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
    },
    intervalLabel: {
        fontSize: 14,
        flex: 1,
    },
    intervalInput: {
        width: 110,
    },
    actionsRow: {
        marginTop: 8,
        flexDirection: 'row',
        gap: 10,
        flexWrap: 'wrap',
    },
});
