package com.isaacpos.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import org.junit.Test;

public class NativeCrashTelemetryManagerTest {

    @Test
    public void retainUnackedIds_removesOnlyConfirmedReportsAndKeepsPendingOnes() {
        List<String> existing = Arrays.asList("crash-1", "crash-2", "crash-3");
        Set<String> ack = new HashSet<>(Arrays.asList("crash-1", "crash-3"));

        List<String> remaining = NativeCrashTelemetryManager.retainUnackedIds(existing, ack);
        assertEquals(Collections.singletonList("crash-2"), remaining);
    }

    @Test
    public void retainUnackedIds_preservesAllReportsWhenAckIsEmptyOrNull() {
        List<String> existing = Arrays.asList("crash-a", "crash-b");

        assertEquals(existing, NativeCrashTelemetryManager.retainUnackedIds(existing, Collections.emptySet()));
        assertEquals(existing, NativeCrashTelemetryManager.retainUnackedIds(existing, null));
        assertTrue(NativeCrashTelemetryManager.retainUnackedIds(null, Collections.singleton("crash-a")).isEmpty());
    }

    @Test
    public void trimIdWindow_enforcesMaxStoredReportsKeepingMostRecentEntries() {
        List<String> twelve = Arrays.asList(
            "r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8", "r9", "r10", "r11", "r12"
        );
        List<String> trimmed = NativeCrashTelemetryManager.trimIdWindow(twelve, 10);
        assertEquals(10, trimmed.size());
        assertEquals("r3", trimmed.get(0));
        assertEquals("r12", trimmed.get(9));
        assertTrue(NativeCrashTelemetryManager.trimIdWindow(twelve, 0).isEmpty());
    }

    @Test
    public void truncate_safelyBoundsStringsAndHandlesNulls() {
        assertEquals("", NativeCrashTelemetryManager.truncate(null, 100));
        assertEquals("", NativeCrashTelemetryManager.truncate("abc", 0));
        assertEquals("hola", NativeCrashTelemetryManager.truncate("hola", 10));
        assertEquals("hola", NativeCrashTelemetryManager.truncate("hola mundo", 4));
    }
}
