package com.speechtrainerai.rn_java_connector;

import org.junit.Test;

import java.util.Arrays;
import java.util.Collections;
import java.util.Set;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class AsrShutdownCoordinatorTest {
    @Test
    public void cleanupWaitsForEverySessionAndCanOnlyBeClaimedOnce() {
        AsrShutdownCoordinator coordinator = new AsrShutdownCoordinator();
        assertTrue(coordinator.begin(Arrays.asList("training", "command")));
        assertFalse(coordinator.begin(Collections.emptyList()));
        assertTrue(coordinator.terminal("training"));
        assertFalse(coordinator.isReady());
        assertFalse(coordinator.claimCleanup());
        assertTrue(coordinator.terminal("command"));
        assertTrue(coordinator.claimCleanup());
        assertFalse(coordinator.claimCleanup());
        coordinator.complete();
        assertTrue(coordinator.isCompleted());
    }

    @Test
    public void globalTimeoutReturnsOnlyUnfinishedSessionsAndAllowsCleanup() {
        AsrShutdownCoordinator coordinator = new AsrShutdownCoordinator();
        coordinator.begin(Arrays.asList("training", "command"));
        coordinator.terminal("training");
        Set<String> unfinished = coordinator.forceTerminalForRemaining();
        assertEquals(Collections.singleton("command"), unfinished);
        assertTrue(coordinator.isSessionWaitComplete());
        assertTrue(coordinator.isReady());
        assertTrue(coordinator.hasPendingForcedDeliveries());
        assertTrue(coordinator.claimCleanup());
        assertTrue(coordinator.terminal("command"));
        assertFalse(coordinator.terminal("command"));
        assertFalse(coordinator.hasPendingForcedDeliveries());
    }

    @Test
    public void initializationIsBlockedUntilShutdownAndDispatcherHaveFullyCompleted() {
        AsrShutdownCoordinator coordinator = new AsrShutdownCoordinator();
        assertTrue(coordinator.canInitialize());
        coordinator.begin(Collections.emptyList());
        assertFalse(coordinator.canInitialize());
        assertTrue(coordinator.claimCleanup());
        assertFalse(coordinator.canInitialize());
        coordinator.complete();
        assertTrue(coordinator.canInitialize());
        coordinator.reset();
        assertTrue(coordinator.canInitialize());
    }

    @Test
    public void quarantinedWorkerReleasesCleanupClaimForLaterRetry() {
        AsrShutdownCoordinator coordinator = new AsrShutdownCoordinator();
        coordinator.begin(Collections.emptyList());
        assertTrue(coordinator.claimCleanup());
        // A live PCM worker prevents cleanup completion; retain shutdown state but permit
        // one later attempt when the worker-exit callback arrives.
        coordinator.releaseCleanupClaim();
        assertFalse(coordinator.isCompleted());
        assertTrue(coordinator.claimCleanup());
        coordinator.complete();
        assertTrue(coordinator.isCompleted());
    }

    @Test
    public void createdActionDoesNotDecrementActiveStopCallAccounting() {
        AsrShutdownCoordinator coordinator = new AsrShutdownCoordinator();
        coordinator.stopCallStarted(); // ACTIVE runtime has invoked engine.stop().
        coordinator.stopCallFinished(false); // CREATED runtime only queues terminal delivery.
        assertFalse(coordinator.areStopCallsFinished());
        coordinator.stopCallFinished(true);
        assertTrue(coordinator.areStopCallsFinished());
    }
}
