package com.speechtrainerai.siwc;

import static org.junit.Assert.*;

import okhttp3.OkHttpClient;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;
import com.nimbusds.jwt.JWTClaimsSet;
import com.facebook.react.bridge.Promise;
import org.json.JSONObject;

import org.junit.Test;

import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Date;
import java.util.concurrent.FutureTask;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

public class SiwcOAuthFlowTest {
    private interface PromptCall {
        String run() throws Exception;
    }

    private static void assertPromptError(String expectedCode, PromptCall call) throws Exception {
        try {
            call.run();
            fail("Expected prompt error " + expectedCode);
        } catch (SiwcOAuthManager.PromptFailure failure) {
            assertEquals(expectedCode, failure.code);
            assertNotNull(failure.getMessage());
            assertFalse(failure.getMessage().contains("synthetic-access"));
        }
    }

    @Test public void sendPromptRejectsMissingAuthenticationAndEmptyPrompt() throws Exception {
        try (MockWebServer server = new MockWebServer()) {
            server.start();
            assertPromptError(SiwcModels.NOT_AUTHENTICATED, () -> SiwcOAuthManager.executePrompt(
                    new OkHttpClient(), server.url("/responses").toString(), null, "gpt-test", "hello"));
            assertPromptError(SiwcModels.INVALID_PROMPT, () -> SiwcOAuthManager.executePrompt(
                    new OkHttpClient(), server.url("/responses").toString(), "token", "gpt-test", "  "));
            assertEquals(0, server.getRequestCount());
        }
    }

    @Test public void sendPromptBuildsExpectedRequestAndExtractsTextFromMultipleBlocks() throws Exception {
        try (MockWebServer server = new MockWebServer()) {
            server.enqueue(new MockResponse().setResponseCode(200).setHeader("Content-Type", "text/event-stream")
                    .setBody("data: {\"type\":\"response.output_text.delta\",\"delta\":\"First part\"}\n\n"
                            + "data: {\"type\":\"response.output_text.delta\",\"delta\":\"\\nSecond part\"}\n\n"
                            + "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n"));
            server.start();
            String text = SiwcOAuthManager.executePrompt(new OkHttpClient(),
                    server.url("/v1/responses").toString(), "synthetic-access", "gpt-test", "hello there");
            assertEquals("First part\nSecond part", text);
            RecordedRequest request = server.takeRequest();
            assertEquals("POST", request.getMethod());
            assertEquals("/v1/responses", request.getPath());
            assertEquals("Bearer synthetic-access", request.getHeader("Authorization"));
            assertTrue(request.getHeader("Content-Type").startsWith("application/json"));
            JSONObject body = new JSONObject(request.getBody().readUtf8());
            assertEquals("gpt-test", body.getString("model"));
            assertEquals("user", body.getJSONArray("input").getJSONObject(0).getString("role"));
            assertEquals("hello there", body.getJSONArray("input").getJSONObject(0).getString("content"));
            assertFalse(body.getBoolean("store"));
            assertTrue(body.getBoolean("stream"));
        }
    }

    @Test public void sendPromptMapsHttpAndMalformedResponsesToControlledErrors() throws Exception {
        try (MockWebServer server = new MockWebServer()) {
            server.enqueue(new MockResponse().setResponseCode(401).setHeader("Content-Type", "application/json")
                    .setBody("{\"error\":{\"message\":\"Invalid access\"}}"));
            server.enqueue(new MockResponse().setResponseCode(200).setBody("data: not-json\n\n"));
            server.enqueue(new MockResponse().setResponseCode(200).setBody(
                    "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[]}}\n\n"));
            server.enqueue(new MockResponse().setResponseCode(200).setBody(
                    "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"message\":\"Model request failed\"}}}\n\n"));
            server.start();
            String endpoint = server.url("/responses").toString();
            assertPromptError(SiwcModels.API_ERROR, () -> SiwcOAuthManager.executePrompt(
                    new OkHttpClient(), endpoint, "token", "gpt-test", "hello"));
            assertPromptError(SiwcModels.INVALID_RESPONSE, () -> SiwcOAuthManager.executePrompt(
                    new OkHttpClient(), endpoint, "token", "gpt-test", "hello"));
            assertPromptError(SiwcModels.INVALID_RESPONSE, () -> SiwcOAuthManager.executePrompt(
                    new OkHttpClient(), endpoint, "token", "gpt-test", "hello"));
            assertPromptError(SiwcModels.API_ERROR, () -> SiwcOAuthManager.executePrompt(
                    new OkHttpClient(), endpoint, "token", "gpt-test", "hello"));
        }
    }

    @Test public void sendPromptRejectsInvalidModel() throws Exception {
        assertPromptError(SiwcModels.INVALID_MODEL, () -> SiwcOAuthManager.executePrompt(
                new OkHttpClient(), "https://example.invalid/responses", "token", "", "hello"));
    }

    @Test public void pkceUsesRfc7636S256Vector() throws Exception {
        assertEquals("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", SiwcOAuthManager.codeChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"));
    }

    @Test public void verifierIsFreshUrlSafeAndPkceSized() {
        String first = SiwcOAuthManager.randomUrlSafe(32);
        String second = SiwcOAuthManager.randomUrlSafe(32);
        assertNotEquals(first, second);
        assertEquals(43, first.length());
        assertTrue(first.matches("[A-Za-z0-9_-]+"));
    }

    @Test public void pendingTransactionsExpireAfterFiveMinutesAndRejectFutureTimes() {
        long now = 10_000_000L;
        assertTrue(SiwcOAuthManager.isTransactionFresh(now, now));
        assertTrue(SiwcOAuthManager.isTransactionFresh(now, now + SiwcOAuthManager.TRANSACTION_TTL_MS - 1));
        assertFalse(SiwcOAuthManager.isTransactionFresh(now, now + SiwcOAuthManager.TRANSACTION_TTL_MS));
        assertFalse(SiwcOAuthManager.isTransactionFresh(now + 1, now));
    }

    @Test public void signOutDuringActiveSignInPreventsLaterTokenCommit() {
        SiwcAttemptState state = new SiwcAttemptState();
        AtomicInteger rejectCount = new AtomicInteger();
        Promise promise = (Promise) java.lang.reflect.Proxy.newProxyInstance(
                Promise.class.getClassLoader(), new Class<?>[]{Promise.class}, (proxy, method, args) -> {
                    if (method.getName().equals("reject")) rejectCount.incrementAndGet();
                    return null;
                });
        SiwcAttemptState.Attempt attempt = state.begin(promise);
        AtomicBoolean tokensSaved = new AtomicBoolean(false);
        assertNotNull(attempt);
        SiwcAttemptState.Attempt cancelled = state.cancelActive(SiwcModels.AUTH_CANCELLED,
                "Sign-in was cancelled.");
        assertSame(attempt, cancelled);
        assertTrue(cancelled.cancelled);
        assertTrue(cancelled.settled);
        assertFalse(state.runIfCurrent(attempt, () -> tokensSaved.set(true)));
        assertFalse(state.finish(attempt));
        assertNull(state.cancelActive(SiwcModels.AUTH_CANCELLED, "Sign-in was cancelled."));
        assertEquals(1, rejectCount.get());
        assertFalse(tokensSaved.get());
    }

    @Test public void expiredLaunchWaitCannotLaunchCustomTabLater() throws Exception {
        SiwcLaunchGate gate = new SiwcLaunchGate();
        AtomicBoolean browserOpened = new AtomicBoolean(false);
        assertFalse(gate.expire(false));
        assertFalse(gate.runIfOpen(() -> {
            browserOpened.set(true);
            return true;
        }));
        assertFalse(browserOpened.get());
    }

    @Test public void emptyTokenScopeIsParsedAsNoScopes() {
        assertTrue(SiwcOAuthManager.parseScopes(null).isEmpty());
        assertTrue(SiwcOAuthManager.parseScopes("").isEmpty());
        assertTrue(SiwcOAuthManager.parseScopes("   \t ").isEmpty());
        assertEquals(2, SiwcOAuthManager.parseScopes("openid   profile").size());
    }

    @Test public void verifiedSubjectIsStablePerRegistration() {
        assertTrue(SiwcOAuthManager.identityMatches(null, "account-subject"));
        assertTrue(SiwcOAuthManager.identityMatches("account-subject", "account-subject"));
        assertFalse(SiwcOAuthManager.identityMatches("account-subject", "different-subject"));
    }

    @Test public void idTokenClaimsRequireSubjectAndValidateIssuedAtNotBeforeAndAzp() throws Exception {
        long now = 1_800_000_000L;
        JWTClaimsSet base = new JWTClaimsSet.Builder().issuer("https://auth.openai.com")
                .subject("stable-sub").audience("client-id").expirationTime(new Date((now + 300) * 1000L))
                .issueTime(new Date((now - 10) * 1000L)).notBeforeTime(new Date((now - 5) * 1000L))
                .claim("nonce", "nonce-value").build();
        assertTrue(SiwcOAuthManager.validateIdTokenClaims(base, "https://auth.openai.com",
                "client-id", "nonce-value", now));

        JWTClaimsSet missingSub = new JWTClaimsSet.Builder().issuer("https://auth.openai.com")
                .audience("client-id").expirationTime(new Date((now + 300) * 1000L))
                .claim("nonce", "nonce-value").build();
        assertFalse(SiwcOAuthManager.validateIdTokenClaims(missingSub, "https://auth.openai.com",
                "client-id", "nonce-value", now));

        JWTClaimsSet futureIat = new JWTClaimsSet.Builder(base)
                .issueTime(new Date((now + 61) * 1000L)).build();
        assertFalse(SiwcOAuthManager.validateIdTokenClaims(futureIat, "https://auth.openai.com",
                "client-id", "nonce-value", now));

        JWTClaimsSet futureNbf = new JWTClaimsSet.Builder(base)
                .notBeforeTime(new Date((now + 61) * 1000L)).build();
        assertFalse(SiwcOAuthManager.validateIdTokenClaims(futureNbf, "https://auth.openai.com",
                "client-id", "nonce-value", now));

        JWTClaimsSet multiAudienceNoAzp = new JWTClaimsSet.Builder(base)
                .audience(Arrays.asList("client-id", "another-audience")).build();
        assertFalse(SiwcOAuthManager.validateIdTokenClaims(multiAudienceNoAzp, "https://auth.openai.com",
                "client-id", "nonce-value", now));
        JWTClaimsSet multiAudienceWithAzp = new JWTClaimsSet.Builder(multiAudienceNoAzp)
                .claim("azp", "client-id").build();
        assertTrue(SiwcOAuthManager.validateIdTokenClaims(multiAudienceWithAzp, "https://auth.openai.com",
                "client-id", "nonce-value", now));
    }

    @Test public void callbackChecksStateAndConsumesOnlyValidCallbackOnce() throws Exception {
        try (SiwcCallbackServer server = new SiwcCallbackServer(5000)) {
            FutureTask<SiwcModels.Callback> badTask = new FutureTask<>(
                    () -> server.awaitCallback("expected-state-value-123456789", true));
            new Thread(badTask).start();
            sendCallback(server.getRedirectUri(), "wrong-state", "bad-code", "oaiapp_test", 400);
            try {
                badTask.get();
                fail("wrong state accepted");
            } catch (java.util.concurrent.ExecutionException e) {
                assertEquals(SiwcModels.INVALID_STATE, ((SiwcCallbackServer.CallbackException) e.getCause()).code);
            }

            FutureTask<SiwcModels.Callback> goodTask = new FutureTask<>(
                    () -> server.awaitCallback("expected-state-value-123456789", true));
            new Thread(goodTask).start();
            sendCallback(server.getRedirectUri(), "expected-state-value-123456789", "single-use-code", "oaiapp_test", 200);
            assertEquals("single-use-code", goodTask.get().code);
            assertEquals("oaiapp_test", goodTask.get().clientId);
            assertTrue(server.getRedirectUri().startsWith("http://127.0.0.1:"));
            try {
                server.awaitCallback("expected-state-value-123456789", true);
                fail("closed callback listener accepted a replay");
            } catch (java.io.IOException expected) { }
        }
    }

    @Test public void codeExchangeUsesMockResponseAndExpectedFormFields() throws Exception {
        try (MockWebServer server = new MockWebServer()) {
            server.enqueue(new MockResponse().setResponseCode(200).setHeader("Content-Type", "application/json")
                    .setBody("{\"access_token\":\"synthetic-access\",\"refresh_token\":\"synthetic-refresh\","
                            + "\"id_token\":\"synthetic-id\",\"token_type\":\"Bearer\","
                            + "\"expires_in\":3600,\"scope\":\"openid profile email offline_access resource.invoke chatgpt.tokens.use.direct\"}"));
            server.start();
            SiwcModels.OAuthTransaction tx = new SiwcModels.OAuthTransaction("state", "nonce",
                    "verifier", "http://127.0.0.1:45678/auth/callback", "dynamic_agent_client", true);
            SiwcModels.TokenResponse response = SiwcOAuthManager.exchangeCode(new OkHttpClient(),
                    server.url("/token").toString(), "one-time-code", "oaiapp_test", tx);
            assertEquals("synthetic-access", response.accessToken);
            assertEquals("synthetic-refresh", response.refreshToken);
            assertEquals("synthetic-id", response.idToken);
            assertTrue(response.scopes.contains("chatgpt.tokens.use.direct"));
            RecordedRequest request = server.takeRequest();
            assertEquals("POST", request.getMethod());
            assertEquals("application/x-www-form-urlencoded", request.getHeader("Content-Type").split(";")[0]);
            String form = request.getBody().readUtf8();
            assertTrue(form.contains("grant_type=authorization_code"));
            assertTrue(form.contains("client_id=oaiapp_test"));
            assertTrue(form.contains("code=one-time-code"));
            assertTrue(form.contains("code_verifier=verifier"));
            assertTrue(form.contains("redirect_uri=http%3A%2F%2F127.0.0.1%3A45678%2Fauth%2Fcallback"));
            assertTrue(form.contains("resource=https%3A%2F%2Fapi.openai.com%2Fv1"));
            assertFalse(form.contains("client_secret"));
        }
    }

    @Test public void accessDeniedCallbackReturnsCancellationCode() throws Exception {
        try (SiwcCallbackServer server = new SiwcCallbackServer(2000)) {
            FutureTask<SiwcModels.Callback> task = new FutureTask<>(
                    () -> server.awaitCallback("expected-state-value-123456789", false));
            new Thread(task).start();
            String errorUri = server.getRedirectUri()
                    + "?state=expected-state-value-123456789&error=access_denied";
            HttpURLConnection connection = (HttpURLConnection) new URL(errorUri).openConnection();
            assertEquals(200, connection.getResponseCode());
            connection.disconnect();
            try {
                task.get();
                fail("access_denied accepted as success");
            } catch (java.util.concurrent.ExecutionException e) {
                assertEquals(SiwcModels.AUTH_CANCELLED, ((SiwcCallbackServer.CallbackException) e.getCause()).code);
            }
        }
    }

    @Test public void malformedCallbackEncodingReturnsControlledError() throws Exception {
        try (SiwcCallbackServer server = new SiwcCallbackServer(2000)) {
            FutureTask<SiwcModels.Callback> task = new FutureTask<>(
                    () -> server.awaitCallback("expected-state-value-123456789", false));
            new Thread(task).start();
            HttpURLConnection connection = (HttpURLConnection) new URL(server.getRedirectUri()
                    + "?state=%ZZ").openConnection();
            assertEquals(400, connection.getResponseCode());
            connection.disconnect();
            try {
                task.get();
                fail("malformed callback accepted");
            } catch (java.util.concurrent.ExecutionException e) {
                assertEquals(SiwcModels.CALLBACK_SERVER_ERROR,
                        ((SiwcCallbackServer.CallbackException) e.getCause()).code);
            }
        }
    }

    @Test public void callbackTimeoutIsReported() throws Exception {
        try (SiwcCallbackServer server = new SiwcCallbackServer(50)) {
            try {
                server.awaitCallback("expected-state-value-123456789", false);
                fail("listener did not time out");
            } catch (SiwcCallbackServer.CallbackException e) {
                assertEquals(SiwcModels.CALLBACK_TIMEOUT, e.code);
            }
        }
    }

    private static void sendCallback(String redirectUri, String state, String code, String clientId) throws Exception {
        sendCallback(redirectUri, state, code, clientId, 200);
    }

    private static void sendCallback(String redirectUri, String state, String code, String clientId, int expectedStatus) throws Exception {
        String query = "state=" + URLEncoder.encode(state, "UTF-8") + "&code="
                + URLEncoder.encode(code, "UTF-8") + "&client_id=" + URLEncoder.encode(clientId, "UTF-8");
        HttpURLConnection connection = (HttpURLConnection) new URL(redirectUri + "?" + query).openConnection();
        connection.setConnectTimeout(2000);
        connection.setReadTimeout(2000);
        assertEquals(expectedStatus, connection.getResponseCode());
        connection.disconnect();
    }
}
