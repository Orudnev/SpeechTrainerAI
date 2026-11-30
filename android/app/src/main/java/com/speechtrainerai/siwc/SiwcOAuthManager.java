package com.speechtrainerai.siwc;

import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import com.speechtrainerai.BuildConfig;

import androidx.browser.customtabs.CustomTabsIntent;

import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactContext;
import com.facebook.react.bridge.WritableArray;
import com.facebook.react.bridge.WritableMap;
import com.facebook.react.modules.core.DeviceEventManagerModule;
import com.nimbusds.jose.JWSAlgorithm;
import com.nimbusds.jose.util.Base64URL;
import com.nimbusds.jose.jwk.source.JWKSource;
import com.nimbusds.jose.jwk.source.RemoteJWKSet;
import com.nimbusds.jose.proc.JWSVerificationKeySelector;
import com.nimbusds.jose.proc.SecurityContext;
import com.nimbusds.jwt.JWTClaimsSet;
import com.nimbusds.jwt.proc.ConfigurableJWTProcessor;
import com.nimbusds.jwt.proc.DefaultJWTProcessor;
import org.json.JSONArray;
import java.io.BufferedReader;
import okhttp3.FormBody;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;

import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicInteger;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

final class SiwcOAuthManager {
    private static final String PREFS = "siwc_oauth_state";
    private static final String PENDING = "pending_transaction";
    private static final String CLIENT_ID = "issued_client_id";
    private static final String HOST_ID = "ext_agent_host_id";
    private static final String SUBJECT_PREFIX = "verified_sub_";
    private static final String KEY_ALIAS = "SpeechTrainerAI.SIWC.pending.v1";
    static final long TRANSACTION_TTL_MS = 5 * 60 * 1000L;
    private static final int CALLBACK_TIMEOUT_MS = (int) TRANSACTION_TTL_MS;
    private static final String RESPONSES_URL = SiwcModels.RESOURCE + "/responses";
    private static final MediaType JSON_MEDIA_TYPE = MediaType.parse("application/json; charset=utf-8");
    private static final long STREAM_READ_TIMEOUT_SECONDS = 120L;
    static final long REFRESH_EARLY_WINDOW_MS = 60_000L;

    private final Context appContext;
    private final ReactContext reactContext;
    private final SharedPreferences prefs;
    private final SiwcCredentialStore credentialStore;
    private final OkHttpClient http;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final ExecutorService promptExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService modelsExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService streamingExecutor = Executors.newCachedThreadPool();
    private final AtomicInteger listenerCount = new AtomicInteger();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final SiwcAttemptState attempts = new SiwcAttemptState();
    private final Object refreshLock = new Object();
    private final Object sessionStateLock = new Object();
    private final AtomicLong sessionGeneration = new AtomicLong();
    private final AtomicLong credentialGeneration = new AtomicLong();
    private final Object debugDiagnosticsLock = new Object();
    private final ArrayDeque<JSONObject> debugDiagnostics = new ArrayDeque<>();
    private final CountDownLatch restorationComplete = new CountDownLatch(1);
    private volatile SiwcModels.TokenResponse memoryTokens;
    private volatile JSONObject memoryIdentity;
    private volatile SiwcCredentials memoryCredentials;
    private volatile Long debugExpiresAtOverride;
    private volatile boolean debugIgnoreEarliestRefreshAt;

    SiwcOAuthManager(Context context) {
        reactContext = context instanceof ReactContext ? (ReactContext)context : null;
        appContext = context.getApplicationContext();
        prefs = appContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        credentialStore = new SiwcCredentialStore(appContext);
        http = new OkHttpClient.Builder().build();
        executor.execute(() -> { try { restoreCredentials(); } finally { restorationComplete.countDown(); } });
    }

    private void restoreCredentials() {
        long generation=sessionGeneration.get();
        try {
            SiwcCredentials c=credentialStore.loadCredentials(); if(c==null)return;
            String registered=prefs.getString(CLIENT_ID,null), host=prefs.getString(HOST_ID,null);
            if(!c.clientId.equals(registered)||!c.hostId.equals(host)) return;
            String subjectKey=subjectKey(c.clientId);
            String registeredSubject=prefs.getString(subjectKey,null);
            if(registeredSubject==null||!identityMatches(registeredSubject,c.subject))return;
            JSONObject identity=new JSONObject(); identity.put("sub",c.subject); identity.put("id_token",c.idToken);
            if(c.name!=null)identity.put("name",c.name); if(c.email!=null)identity.put("email",c.email);
            synchronized(sessionStateLock) {
                if(sessionGeneration.get()!=generation)return;
                memoryTokens=new SiwcModels.TokenResponse(c.accessToken,c.refreshToken,c.idToken,c.tokenType,c.scopes,c.expiresAt,c.earliestRefreshAt);
                memoryCredentials=c;
                memoryIdentity=identity;
                credentialGeneration.incrementAndGet();
            }
        } catch(Exception e) { android.util.Log.w("SiwcOAuthManager","Could not restore SIWC credentials.",e); }
    }

    void signIn(Activity activity, Promise promise) {
        if (activity == null) {
            promise.reject(SiwcModels.AUTH_FAILED, "An Android activity is not available.");
            return;
        }
        SiwcAttemptState.Attempt attempt = attempts.begin(promise);
        if (attempt == null) {
            promise.reject(SiwcModels.AUTH_FAILED, "A sign-in attempt is already active.");
            return;
        }
        try {
            executor.execute(() -> runSignIn(activity, attempt));
        } catch (RuntimeException rejected) {
            if (attempts.finish(attempt)) promise.reject(SiwcModels.AUTH_FAILED, "Sign-in could not be started.");
        }
    }

    private void runSignIn(Activity activity, SiwcAttemptState.Attempt attempt) {
        String errorCode = SiwcModels.AUTH_FAILED;
        String safeMessage = "Sign-in could not be completed.";
        SiwcCallbackServer listener = null;
        try {
            if (!attempts.isCurrent(attempt)) return;
            discardPriorPendingTransaction();
            if (!attempts.isCurrent(attempt)) return;
            listener = new SiwcCallbackServer(CALLBACK_TIMEOUT_MS);
            final SiwcCallbackServer createdListener = listener;
            if (!attempts.runIfCurrent(attempt, () -> attempt.callbackServer = createdListener)) {
                listener.close();
                return;
            }
            SiwcModels.OAuthTransaction tx = createTransaction(listener.getRedirectUri());
            final Exception[] storageFailure = {null};
            if (!attempts.runIfCurrent(attempt, () -> {
                try { savePendingTransaction(tx, System.currentTimeMillis()); }
                catch (Exception e) { storageFailure[0] = e; }
            })) return;
            if (storageFailure[0] != null) {
                android.util.Log.e("SiwcOAuthManager",
                        "Failed to save pending sign-in transaction.", storageFailure[0]);
                throw new OAuthFailure(SiwcModels.STORAGE_ERROR, "Could not save the pending sign-in.");
            }
            listener.setOnCallbackConsumed(() -> {
                final boolean[] cleared = {false};
                if (!attempts.runIfCurrent(attempt, () -> cleared[0] = clearPendingTransaction())
                        || !cleared[0]) throw new IllegalStateException("Could not consume pending state.");
            });

            String authorizeUrl = buildAuthorizationUrl(tx, !tx.newRegistration);
            final String launchUrl = authorizeUrl;
            if (activity.isFinishing() || activity.isDestroyed()) {
                throw new OAuthFailure(SiwcModels.AUTH_FAILED, "The Android activity is unavailable.");
            }
            boolean launched = runOnMainAndWait(activity, launchUrl, attempt);
            if (!launched) throw new OAuthFailure(SiwcModels.AUTH_FAILED, "Could not open the system browser.");

            SiwcModels.Callback callback;
            try {
                callback = listener.awaitCallback(tx.state, tx.newRegistration);
            } catch (SiwcCallbackServer.CallbackException e) {
                throw new OAuthFailure(e.code, safeErrorMessage(e.code));
            }
            if (!attempts.isCurrent(attempt)) return;
            // Consume the transaction before using its code. Its state, verifier and code are one-shot.
            String issuedClientId = tx.newRegistration ? callback.clientId : tx.clientId;
            if (issuedClientId == null || issuedClientId.isEmpty()
                    || (!tx.newRegistration && callback.clientId != null
                    && !tx.clientId.equals(callback.clientId))) {
                throw new OAuthFailure(SiwcModels.AUTH_FAILED, "The authorization response did not match this account.");
            }
            if (tx.newRegistration) {
                final boolean[] saved = {false};
                if (!attempts.runIfCurrent(attempt, () -> saved[0] = prefs.edit()
                        .putString(CLIENT_ID, issuedClientId).commit())) return;
                if (!saved[0]) throw new OAuthFailure(SiwcModels.STORAGE_ERROR, "Could not save the registered client.");
            }

            SiwcModels.TokenResponse tokens = exchangeCode(callback.code, issuedClientId, tx);
            if (!attempts.isCurrent(attempt)) return;
            JSONObject identity = verifyIdToken(tokens.idToken, issuedClientId, tx.nonce);
            String subject = identity.optString("sub", "");
            bindVerifiedSubject(attempt, issuedClientId, subject);
            if (!tokens.scopes.contains("chatgpt.tokens.use.direct")) {
                throw new OAuthFailure(SiwcModels.REQUIRED_SCOPE_MISSING,
                        "ChatGPT plan usage permission was not granted.");
            }
            SiwcCredentials credentials=new SiwcCredentials(tokens.accessToken,tokens.refreshToken,tokens.idToken,
                    tokens.tokenType,tokens.expiresAt,tokens.earliestRefreshAt,tokens.scopes,issuedClientId,getExtAgentHostId(),subject,
                    identity.optString("name",null),identity.optString("email",null),System.currentTimeMillis());
            WritableMap result = createSignInResult(identity, tokens.scopes);
            synchronized(refreshLock) {
                if(!attempts.isCurrent(attempt))return;
                try {credentialStore.saveCredentials(credentials);}
                catch(Exception storageError) {throw new OAuthFailure(SiwcModels.STORAGE_ERROR,"Could not securely save the SIWC session.");}
                if (!attempts.runIfCurrent(attempt, () -> {
                    synchronized(sessionStateLock) {
                        sessionGeneration.incrementAndGet();
                        memoryTokens = tokens;
                        memoryIdentity = identity;
                        memoryCredentials = credentials;
                        credentialGeneration.incrementAndGet();
                    }
                })) return;
            }
            attempts.finish(attempt, () -> attempt.promise.resolve(result));
            return;
        } catch (OAuthFailure e) {
            errorCode = e.code;
            safeMessage = e.getMessage();
        } catch (Exception e) {
            errorCode = e instanceof IOException ? SiwcModels.NETWORK_ERROR : SiwcModels.AUTH_FAILED;
            safeMessage = errorCode.equals(SiwcModels.NETWORK_ERROR)
                    ? "A network error interrupted sign-in." : "Sign-in could not be completed.";
        } finally {
            if (listener != null) listener.close();
            attempt.callbackServer = null;
            final String failureCode = errorCode;
            final String failureMessage = safeMessage;
            // Complete under the attempt lock so signOut cannot interleave between
            // the terminal state transition and Promise settlement.
            attempts.finish(attempt, () -> {
                boolean cleared = clearPendingTransaction();
                attempt.promise.reject(cleared ? failureCode : SiwcModels.STORAGE_ERROR,
                        cleared ? failureMessage : "Could not clear the pending sign-in.");
            });
        }
    }

    private boolean runOnMainAndWait(Activity activity, String url,
                                     SiwcAttemptState.Attempt attempt) throws InterruptedException {
        final SiwcLaunchGate gate = new SiwcLaunchGate();
        final CountDownLatch completed = new CountDownLatch(1);
        final boolean[] result = {false};
        boolean posted = mainHandler.post(() -> {
            try {
                result[0] = gate.runIfOpen(() -> {
                    final boolean[] launched = {false};
                    boolean active = attempts.runIfCurrent(attempt, () -> {
                        if (!activity.isFinishing() && !activity.isDestroyed()) {
                            new CustomTabsIntent.Builder().build().launchUrl(activity, Uri.parse(url));
                            launched[0] = true;
                        }
                    });
                    return active && launched[0];
                });
            } catch (Exception ignored) {
                result[0] = false;
            } finally {
                completed.countDown();
            }
        });
        if (!posted) return false;
        try {
            if (completed.await(10, TimeUnit.SECONDS)) return result[0];
        } catch (InterruptedException interrupted) {
            gate.expire(result[0]);
            Thread.currentThread().interrupt();
            throw interrupted;
        }
        return gate.expire(result[0]);
    }

    private SiwcModels.OAuthTransaction createTransaction(String redirectUri) throws Exception {
        String state = randomUrlSafe(32);
        String nonce = randomUrlSafe(32);
        String verifier = randomUrlSafe(32);
        String clientId = prefs.getString(CLIENT_ID, null);
        return new SiwcModels.OAuthTransaction(state, nonce, verifier, redirectUri,
                clientId == null ? "dynamic_agent_client" : clientId, clientId == null);
    }

    static String randomUrlSafe(int bytes) {
        byte[] random = new byte[bytes];
        new SecureRandom().nextBytes(random);
        return Base64URL.encode(random).toString();
    }

    static String codeChallenge(String verifier) throws Exception {
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.US_ASCII));
        return Base64URL.encode(digest).toString();
    }

    static boolean isTransactionFresh(long createdAt, long now) {
        long age = now - createdAt;
        return age >= 0 && age < TRANSACTION_TTL_MS;
    }

    String getExtAgentHostId() throws Exception {
        String hostId = prefs.getString(HOST_ID, null);
        if (hostId == null) {
            hostId = "urn:uuid:" + UUID.randomUUID().toString();
            if (!prefs.edit().putString(HOST_ID, hostId).commit()) {
                throw new OAuthFailure(SiwcModels.STORAGE_ERROR, "Could not save the host identifier.");
            }
        }
        return hostId;
    }

    String buildAuthorizationUrl(SiwcModels.OAuthTransaction tx, boolean includeHints) throws Exception {
        Uri.Builder builder = Uri.parse(SiwcModels.AUTHORIZE_URL).buildUpon()
                .appendQueryParameter("client_id", tx.clientId)
                .appendQueryParameter("ext_agent_host_id", getExtAgentHostId())
                .appendQueryParameter("response_type", "code")
                .appendQueryParameter("redirect_uri", tx.redirectUri)
                .appendQueryParameter("scope", "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct")
                .appendQueryParameter("resource", SiwcModels.RESOURCE)
                .appendQueryParameter("state", tx.state)
                .appendQueryParameter("nonce", tx.nonce)
                .appendQueryParameter("code_challenge_method", "S256")
                .appendQueryParameter("code_challenge", codeChallenge(tx.verifier));
        if (tx.newRegistration) builder.appendQueryParameter("agent_name_hint", "SpeechTrainerAI");
        if (includeHints && memoryIdentity != null && memoryIdentity.optString("id_token").length() > 0)
            builder.appendQueryParameter("id_token_hint", memoryIdentity.optString("id_token"));
        return builder.build().toString();
    }

    private SiwcModels.TokenResponse exchangeCode(String code, String clientId,
                                                   SiwcModels.OAuthTransaction tx) throws Exception {
        return exchangeCode(http, SiwcModels.TOKEN_URL, code, clientId, tx);
    }

    static SiwcModels.TokenResponse exchangeCode(OkHttpClient http, String tokenUrl, String code,
                                                   String clientId, SiwcModels.OAuthTransaction tx) throws Exception {
        RequestBody body = new FormBody.Builder()
                .add("grant_type", "authorization_code")
                .add("client_id", clientId)
                .add("code", code)
                .add("code_verifier", tx.verifier)
                .add("redirect_uri", tx.redirectUri)
                .add("resource", SiwcModels.RESOURCE)
                .build();
        Request request = new Request.Builder().url(tokenUrl).post(body).build();
        try (Response response = http.newCall(request).execute()) {
            if (!response.isSuccessful() || response.body() == null)
                throw new OAuthFailure(SiwcModels.TOKEN_EXCHANGE_FAILED, "Token exchange failed.");
            JSONObject json = new JSONObject(response.body().string());
            String access = json.optString("access_token", "");
            String refresh = json.optString("refresh_token", "");
            String id = json.optString("id_token", "");
            String scopeString = json.optString("scope", "");
            long expires = json.optLong("expires_in", 0);
            if (access.isEmpty() || refresh.isEmpty() || id.isEmpty() || expires <= 0)
                throw new OAuthFailure(SiwcModels.TOKEN_EXCHANGE_FAILED, "Token response was incomplete.");
            Set<String> scopes = parseScopes(scopeString);
            return new SiwcModels.TokenResponse(access, refresh, id, json.optString("token_type","Bearer"), scopes,
                    System.currentTimeMillis() + expires * 1000L, 0L);
        }
    }

    static Set<String> parseScopes(String scopeString) {
        if (scopeString == null || scopeString.trim().isEmpty()) return java.util.Collections.emptySet();
        return new HashSet<>(Arrays.asList(scopeString.trim().split("\\s+")));
    }

    private JSONObject verifyIdToken(String serialized, String clientId, String nonce) throws Exception {
        JSONObject discovery = getJson(SiwcModels.DISCOVERY_URL);
        String issuer = discovery.getString("issuer");
        URL jwksUrl = new URL(discovery.getString("jwks_uri"));
        JSONArray supportedAlgorithms = discovery.getJSONArray("id_token_signing_alg_values_supported");
        boolean rs256Supported = false;
        for (int i = 0; i < supportedAlgorithms.length(); i++) {
            if (JWSAlgorithm.RS256.getName().equals(supportedAlgorithms.optString(i))) {
                rs256Supported = true;
                break;
            }
        }
        if (!rs256Supported) throw new OAuthFailure(SiwcModels.ID_TOKEN_INVALID,
                "OpenID configuration does not advertise the expected signing algorithm.");
        JWKSource<SecurityContext> jwkSource = new RemoteJWKSet<>(jwksUrl);
        ConfigurableJWTProcessor<SecurityContext> processor = new DefaultJWTProcessor<>();
        processor.setJWSKeySelector(new JWSVerificationKeySelector<>(JWSAlgorithm.RS256, jwkSource));
        final JWTClaimsSet claims;
        try {
            claims = processor.process(serialized, null);
        } catch (Exception invalidJwt) {
            throw new OAuthFailure(SiwcModels.ID_TOKEN_INVALID, "Identity token validation failed.");
        }
        if (!validateIdTokenClaims(claims, issuer, clientId, nonce, System.currentTimeMillis() / 1000L)) {
            throw new OAuthFailure(SiwcModels.ID_TOKEN_INVALID, "Identity token validation failed.");
        }
        JSONObject identity = new JSONObject();
        if (claims.getStringClaim("email") != null) identity.put("email", claims.getStringClaim("email"));
        if (claims.getStringClaim("name") != null) identity.put("name", claims.getStringClaim("name"));
        identity.put("sub", claims.getSubject());
        // Kept in native memory only; used as id_token_hint while this process lives.
        identity.put("id_token", serialized);
        return identity;
    }

    private JSONObject verifyRefreshedIdToken(String serialized,String clientId,String expectedSubject) throws Exception {
        JSONObject discovery=getJson(SiwcModels.DISCOVERY_URL);
        String issuer=discovery.getString("issuer"); URL jwksUrl=new URL(discovery.getString("jwks_uri"));
        JSONArray algorithms=discovery.getJSONArray("id_token_signing_alg_values_supported"); boolean supported=false;
        for(int i=0;i<algorithms.length();i++)if(JWSAlgorithm.RS256.getName().equals(algorithms.optString(i)))supported=true;
        if(!supported)throw new IOException("Expected ID token algorithm is unavailable.");
        ConfigurableJWTProcessor<SecurityContext> processor=new DefaultJWTProcessor<>();
        processor.setJWSKeySelector(new JWSVerificationKeySelector<>(JWSAlgorithm.RS256,new RemoteJWKSet<>(jwksUrl)));
        JWTClaimsSet claims=processor.process(serialized,null);
        List<String> audience=claims.getAudience(); String azp=claims.getStringClaim("azp"); long now=System.currentTimeMillis();
        if(!expectedSubject.equals(claims.getSubject())||!issuer.equals(claims.getIssuer())||audience==null||!audience.contains(clientId)
                ||claims.getExpirationTime()==null||claims.getExpirationTime().getTime()<=now
                ||(audience.size()>1&&!clientId.equals(azp))||(azp!=null&&!clientId.equals(azp)))
            throw new IOException("Refreshed identity token validation failed.");
        long futureLimit=now+60_000L;
        if((claims.getIssueTime()!=null&&claims.getIssueTime().getTime()>futureLimit)
                ||(claims.getNotBeforeTime()!=null&&claims.getNotBeforeTime().getTime()>futureLimit))
            throw new IOException("Refreshed identity token is not yet valid.");
        JSONObject identity=new JSONObject().put("sub",expectedSubject).put("id_token",serialized);
        if(claims.getStringClaim("email")!=null)identity.put("email",claims.getStringClaim("email"));
        if(claims.getStringClaim("name")!=null)identity.put("name",claims.getStringClaim("name"));
        return identity;
    }

    static boolean validateIdTokenClaims(JWTClaimsSet claims, String issuer, String clientId,
                                         String nonce, long nowSeconds) {
        try {
            String subject = claims.getSubject();
            java.util.List<String> audience = claims.getAudience();
            if (subject == null || subject.trim().isEmpty() || !issuer.equals(claims.getIssuer())
                    || audience == null || !audience.contains(clientId)
                    || claims.getExpirationTime() == null
                    || claims.getExpirationTime().getTime() / 1000L <= nowSeconds
                    || !constantTimeEquals(nonce, claims.getStringClaim("nonce"))) return false;

            long futureLimitMillis = (nowSeconds + 60L) * 1000L;
            java.util.Date issuedAt = claims.getIssueTime();
            java.util.Date notBefore = claims.getNotBeforeTime();
            if ((issuedAt != null && issuedAt.getTime() > futureLimitMillis)
                    || (notBefore != null && notBefore.getTime() > futureLimitMillis)) return false;

            String authorizedParty = claims.getStringClaim("azp");
            if (audience.size() > 1 && !clientId.equals(authorizedParty)) return false;
            return authorizedParty == null || clientId.equals(authorizedParty);
        } catch (Exception invalidClaims) {
            return false;
        }
    }

    private static boolean constantTimeEquals(String expected, String actual) {
        if (expected == null || actual == null) return false;
        return MessageDigest.isEqual(expected.getBytes(StandardCharsets.UTF_8),
                actual.getBytes(StandardCharsets.UTF_8));
    }

    static boolean identityMatches(String expectedSubject, String actualSubject) {
        return expectedSubject == null || constantTimeEquals(expectedSubject, actualSubject);
    }

    private void bindVerifiedSubject(SiwcAttemptState.Attempt attempt, String clientId, String subject)
            throws OAuthFailure {
        if (subject == null || subject.trim().isEmpty())
            throw new OAuthFailure(SiwcModels.ID_TOKEN_INVALID, "Identity token subject is missing.");
        final String key;
        try { key=subjectKey(clientId); } catch (Exception e) {
            throw new OAuthFailure(SiwcModels.STORAGE_ERROR, "Could not identify the registered account.");
        }
        String existingSubject = prefs.getString(key, null);
        if (!identityMatches(existingSubject, subject))
            throw new OAuthFailure(SiwcModels.ACCOUNT_MISMATCH,
                    "This registration belongs to a different ChatGPT account.");
        if (existingSubject == null) {
            final boolean[] saved = {false};
            if (!attempts.runIfCurrent(attempt, () -> saved[0] = prefs.edit().putString(key, subject).commit())) return;
            if (!saved[0]) throw new OAuthFailure(SiwcModels.STORAGE_ERROR, "Could not save the account identity.");
        }
    }

    private static String subjectKey(String clientId) throws Exception {
        byte[] digest=MessageDigest.getInstance("SHA-256").digest(clientId.getBytes(StandardCharsets.UTF_8));
        return SUBJECT_PREFIX+Base64URL.encode(digest).toString();
    }

    private JSONObject getJson(String url) throws Exception {
        try (Response response = http.newCall(new Request.Builder().url(url).get().build()).execute()) {
            if (!response.isSuccessful() || response.body() == null) throw new IOException("Discovery request failed.");
            return new JSONObject(response.body().string());
        }
    }

    private void savePendingTransaction(SiwcModels.OAuthTransaction tx, long createdAt) throws Exception {
        JSONObject json = new JSONObject();
        json.put("state", tx.state); json.put("nonce", tx.nonce); json.put("verifier", tx.verifier);
        json.put("redirect_uri", tx.redirectUri); json.put("client_id", tx.clientId);
        json.put("new_registration", tx.newRegistration); json.put("created_at", createdAt);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        // Android Keystore requires a provider-generated IV for keys configured with
        // randomized encryption. Persist that IV with the ciphertext for decryption.
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey());
        byte[] iv = cipher.getIV();
        if (iv == null || iv.length != 12) throw new IOException("Could not generate encryption IV.");
        byte[] encrypted = cipher.doFinal(json.toString().getBytes(StandardCharsets.UTF_8));
        byte[] envelope = new byte[iv.length + encrypted.length];
        System.arraycopy(iv, 0, envelope, 0, iv.length);
        System.arraycopy(encrypted, 0, envelope, iv.length, encrypted.length);
        if (!prefs.edit().putString(PENDING, Base64.encodeToString(envelope, Base64.NO_WRAP)).commit())
            throw new IOException("Could not save pending sign-in.");
    }

    private void discardPriorPendingTransaction() throws OAuthFailure {
        String encoded = prefs.getString(PENDING, null);
        if (encoded == null) return;
        try {
            byte[] envelope = Base64.decode(encoded, Base64.DEFAULT);
            if (envelope.length < 29) throw new IOException("Invalid pending transaction.");
            byte[] iv = Arrays.copyOfRange(envelope, 0, 12);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), new GCMParameterSpec(128, iv));
            String clear = new String(cipher.doFinal(Arrays.copyOfRange(envelope, 12, envelope.length)), StandardCharsets.UTF_8);
            JSONObject json = new JSONObject(clear);
            long createdAt = json.getLong("created_at");
            String redirect = json.getString("redirect_uri");
            URI uri = URI.create(redirect);
            boolean isNewRegistration = json.getBoolean("new_registration");
            String persistedClientId = prefs.getString(CLIENT_ID, null);
            if (!isTransactionFresh(createdAt, System.currentTimeMillis()) || !"http".equals(uri.getScheme())
                    || !"127.0.0.1".equals(uri.getHost()) || !SiwcModels.CALLBACK_PATH.equals(uri.getPath())
                    || uri.getPort() < 1 || uri.getPort() > 65535
                    || json.getString("state").length() < 32 || json.getString("nonce").length() < 32
                    || json.getString("verifier").length() < 43
                    || (isNewRegistration && !"dynamic_agent_client".equals(json.getString("client_id")))
                    || (!isNewRegistration && (persistedClientId == null
                    || !json.getString("client_id").equals(persistedClientId)))) {
                throw new IOException("Pending transaction is invalid or expired.");
            }
        } catch (Exception ignored) {
            // A damaged or expired transaction cannot be resumed.
        }
        // The old process no longer owns a listener or Promise. Never replay its state,
        // nonce, verifier, or authorization request; a fresh sign-in is a new transaction.
        if (!clearPendingTransaction()) {
            throw new OAuthFailure(SiwcModels.STORAGE_ERROR, "Could not clear an interrupted sign-in.");
        }
    }

    private SecretKey getOrCreateKey() throws Exception {
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);
        java.security.Key existing = keyStore.getKey(KEY_ALIAS, null);
        if (existing instanceof SecretKey) return (SecretKey) existing;
        KeyGenerator generator = KeyGenerator.getInstance("AES", "AndroidKeyStore");
        generator.init(new android.security.keystore.KeyGenParameterSpec.Builder(KEY_ALIAS,
                android.security.keystore.KeyProperties.PURPOSE_ENCRYPT
                        | android.security.keystore.KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(android.security.keystore.KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(android.security.keystore.KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256).build());
        return generator.generateKey();
    }

    private boolean clearPendingTransaction() { return prefs.edit().remove(PENDING).commit(); }

    private WritableMap createSignInResult(JSONObject identity, Set<String> scopes) {
        WritableMap result = Arguments.createMap();
        result.putBoolean("authorized", true);
        WritableMap account = Arguments.createMap();
        if (identity.has("email")) account.putString("email", identity.optString("email"));
        if (identity.has("name")) account.putString("name", identity.optString("name"));
        result.putMap("account", account);
        WritableArray scopeArray = Arguments.createArray();
        for (String scope : scopes) scopeArray.pushString(scope);
        result.putArray("scopes", scopeArray);
        return result;
    }

    private WritableMap connectionStatus() {
        WritableMap status = Arguments.createMap();
        status.putBoolean("connected", memoryTokens != null);
        if (memoryTokens != null && memoryIdentity != null) {
            WritableMap account = Arguments.createMap();
            if (memoryIdentity.has("email")) account.putString("email", memoryIdentity.optString("email"));
            if (memoryIdentity.has("name")) account.putString("name", memoryIdentity.optString("name"));
            status.putMap("account", account);
            WritableArray scopes = Arguments.createArray();
            for (String scope : memoryTokens.scopes) scopes.pushString(scope);
            status.putArray("scopes", scopes);
        }
        return status;
    }

    WritableMap debugSetExpiryOverrideForTesting(long secondsFromNow,boolean bypassEarliestRefreshAt) {
        if(!BuildConfig.DEBUG)throw new IllegalStateException("Debug SIWC controls are unavailable.");
        if(secondsFromNow<0||secondsFromNow>86_400)throw new IllegalArgumentException("Expiry offset must be between 0 and 86400 seconds.");
        synchronized(refreshLock) {
            if(memoryCredentials==null)throw new IllegalStateException("A connected SIWC session is required.");
            debugExpiresAtOverride=System.currentTimeMillis()+secondsFromNow*1000L;
            debugIgnoreEarliestRefreshAt=bypassEarliestRefreshAt;
        }
        recordDebugEvent("expiry_override_set",debugDetails("expires_in_ms",secondsFromNow*1000L,
                "earliest_refresh_bypassed",bypassEarliestRefreshAt,"credential_generation",credentialGeneration.get()));
        return debugDiagnosticsSnapshot();
    }

    void debugResetExpiryOverrideForTesting() {
        if(!BuildConfig.DEBUG)throw new IllegalStateException("Debug SIWC controls are unavailable.");
        synchronized(refreshLock) {debugExpiresAtOverride=null;debugIgnoreEarliestRefreshAt=false;}
        recordDebugEvent("expiry_override_reset",debugDetails("credential_generation",credentialGeneration.get()));
    }

    WritableMap debugDiagnosticsSnapshot() {
        if(!BuildConfig.DEBUG)throw new IllegalStateException("Debug SIWC diagnostics are unavailable.");
        WritableMap result=Arguments.createMap(); result.putBoolean("connected",memoryCredentials!=null);
        result.putDouble("credentialGeneration",credentialGeneration.get());
        SiwcCredentials current=memoryCredentials;
        if(current!=null) {
            long expiry=debugExpiresAtOverride==null?current.expiresAt:debugExpiresAtOverride;
            result.putDouble("expiresInMs",expiry-System.currentTimeMillis());
            result.putDouble("earliestRefreshInMs",Math.max(0,current.earliestRefreshAt-System.currentTimeMillis()));
            result.putBoolean("expiryOverrideActive",debugExpiresAtOverride!=null);
            result.putBoolean("earliestRefreshBypassActive",debugIgnoreEarliestRefreshAt&&debugExpiresAtOverride!=null);
        }
        WritableArray events=Arguments.createArray();
        synchronized(debugDiagnosticsLock) {
            for(JSONObject event:debugDiagnostics) {
                WritableMap item=Arguments.createMap(); java.util.Iterator<String> keys=event.keys();
                while(keys.hasNext()) {String key=keys.next();Object value=event.opt(key);
                    if(value instanceof Boolean)item.putBoolean(key,(Boolean)value);
                    else if(value instanceof Number)item.putDouble(key,((Number)value).doubleValue());
                    else if(value instanceof String)item.putString(key,(String)value);
                }
                events.pushMap(item);
            }
        }
        result.putArray("events",events);return result;
    }

    private void recordDebugEvent(String name,JSONObject details) {
        if(!BuildConfig.DEBUG)return;
        JSONObject event=new JSONObject();
        try {event.put("event",name);if(details!=null) {
            java.util.Iterator<String> keys=details.keys();while(keys.hasNext()){String key=keys.next();event.put(key,details.get(key));}
        }} catch(Exception ignored) {return;}
        synchronized(debugDiagnosticsLock) {if(debugDiagnostics.size()>=100)debugDiagnostics.removeFirst();debugDiagnostics.addLast(event);}
        android.util.Log.d("SIWC_DEBUG",event.toString());
    }

    private void recordApiRequest(String operation,long generation,int attempt) {
        recordDebugEvent("api_request",debugDetails("operation",operation,"credential_generation",generation,"attempt",attempt));
    }

    private static JSONObject debugDetails(Object... values) {
        JSONObject result=new JSONObject();
        try {for(int i=0;i+1<values.length;i+=2)result.put(String.valueOf(values[i]),values[i+1]);}
        catch(Exception ignored) {}
        return result;
    }

    void getConnectionStatus(Promise promise) {
        try { executor.execute(() -> promise.resolve(connectionStatus())); }
        catch(RuntimeException e) { promise.reject(SiwcModels.STORAGE_ERROR,"Could not read the SIWC connection state."); }
    }

    static boolean shouldRefresh(long now, long expiresAt, long earliestRefreshAt) {
        return expiresAt - now <= REFRESH_EARLY_WINDOW_MS && (earliestRefreshAt <= 0 || now >= earliestRefreshAt);
    }
    static boolean shouldRetryUnauthorized(int statusCode) { return statusCode==401; }
    interface RefreshOperation<T> { T run() throws RefreshFailure; }
    interface ApiOperation<T> { T run(String accessToken) throws ApiFailure; }
    static <T> T runSingleFlight(Object lock,RefreshOperation<T> operation) throws RefreshFailure {
        synchronized(lock) { return operation.run(); }
    }
    static <T> T runWithOneUnauthorizedRetry(String accessToken,ApiOperation<T> request,RefreshOperation<String> refresh)
            throws ApiFailure,RefreshFailure {
        try{return request.run(accessToken);}
        catch(ApiFailure failure) {
            if(!shouldRetryUnauthorized(failure.httpStatus))throw failure;
            return request.run(refresh.run());
        }
    }

    private AccessSnapshot getUsableAccessToken(String operation) throws RefreshFailure {
        try { restorationComplete.await(); }
        catch(InterruptedException e) { Thread.currentThread().interrupt(); throw new RefreshFailure(SiwcModels.TOKEN_REFRESH_TEMPORARY,"The SIWC session could not be loaded."); }
        return runSingleFlight(refreshLock, () -> {
            SiwcCredentials current=memoryCredentials;
            if(current==null||memoryTokens==null)throw new RefreshFailure(SiwcModels.NOT_AUTHENTICATED,"Sign in before making this request.");
            long now=System.currentTimeMillis();
            long expiry=debugExpiresAtOverride==null?current.expiresAt:debugExpiresAtOverride;
            long earliest=debugIgnoreEarliestRefreshAt&&debugExpiresAtOverride!=null?0:current.earliestRefreshAt;
            boolean required=expiry-now<=REFRESH_EARLY_WINDOW_MS;
            boolean permitted=earliest<=0||now>=earliest;
            recordDebugEvent("api_refresh_decision",debugDetails("operation",operation,"refresh_required",required,
                    "refresh_permitted",permitted,"expires_in_ms",expiry-now,"earliest_refresh_in_ms",Math.max(0,earliest-now),
                    "credential_generation",credentialGeneration.get()));
            if(required&&permitted) {current=refreshLocked(current);expiry=current.expiresAt;}
            if(expiry<=System.currentTimeMillis())throw new RefreshFailure(SiwcModels.TOKEN_REFRESH_TEMPORARY,"The access token expired before it can be refreshed.");
            return new AccessSnapshot(current.accessToken,current,credentialGeneration.get());
        });
    }

    private static final class AccessSnapshot {
        final String accessToken; final SiwcCredentials credentials; final long generation;
        AccessSnapshot(String accessToken,SiwcCredentials credentials,long generation){this.accessToken=accessToken;this.credentials=credentials;this.generation=generation;}
    }

    private String refreshAfterUnauthorized(SiwcCredentials used) throws RefreshFailure {
        return runSingleFlight(refreshLock, () -> {
            SiwcCredentials current=memoryCredentials;
            if(current==null)throw new RefreshFailure(SiwcModels.NOT_AUTHENTICATED,"Sign in before making this request.");
            if(current!=used) {
                long now=System.currentTimeMillis();
                if(shouldRefresh(now,current.expiresAt,current.earliestRefreshAt))return refreshLocked(current).accessToken;
                if(current.expiresAt<=now)throw new RefreshFailure(SiwcModels.TOKEN_REFRESH_TEMPORARY,"The access token expired before it can be refreshed.");
                return current.accessToken;
            }
            if(current.earliestRefreshAt>System.currentTimeMillis())
                if(!(debugIgnoreEarliestRefreshAt&&debugExpiresAtOverride!=null))
                    throw new RefreshFailure(SiwcModels.TOKEN_REFRESH_TEMPORARY,"The service has not yet allowed this session to refresh.");
            return refreshLocked(current).accessToken;
        });
    }

    private SiwcCredentials refreshLocked(SiwcCredentials old) throws RefreshFailure {
        recordDebugEvent("refresh_started",debugDetails("credential_generation",credentialGeneration.get()));
        try {
            SiwcCredentials updated=refreshLockedInternal(old);
            debugExpiresAtOverride=null; debugIgnoreEarliestRefreshAt=false;
            recordDebugEvent("refresh_succeeded",debugDetails("credential_generation",credentialGeneration.get()));
            return updated;
        } catch(RefreshFailure failure) {
            recordDebugEvent("refresh_failed",debugDetails("code",failure.code,"credential_generation",credentialGeneration.get()));
            throw failure;
        }
    }

    private SiwcCredentials refreshLockedInternal(SiwcCredentials old) throws RefreshFailure {
        final long generation=sessionGeneration.get();
        JSONObject json;
        try {json=executeRefreshRequest(http,SiwcModels.TOKEN_URL,old.clientId,old.refreshToken);}
        catch(RefreshFailure failure) {
            if(SiwcModels.REAUTH_REQUIRED.equals(failure.code)) {
                if(sessionGeneration.get()!=generation||memoryCredentials!=old)
                    throw new RefreshFailure(SiwcModels.NOT_AUTHENTICATED,"The SIWC session changed during token refresh.");
                try {credentialStore.clearCredentials();}
                catch(Exception e) {throw new RefreshFailure(SiwcModels.STORAGE_ERROR,"Could not clear an invalid SIWC session.");}
                sessionGeneration.incrementAndGet();
                synchronized(sessionStateLock) {memoryCredentials=null;memoryTokens=null;memoryIdentity=null;}
            }
            throw failure;
        }
        String access=json.optString("access_token","").trim();
        String rotatedRefresh=json.optString("refresh_token","").trim();
        long expiresIn=json.optLong("expires_in",0);
        if(access.isEmpty()||expiresIn<=0)throw new RefreshFailure(SiwcModels.TOKEN_REFRESH_TEMPORARY,"The token service returned an incomplete response.");
        long earliest=parseEarliestRefreshAt(json.opt("earliest_refresh_at"));
        Set<String> returnedScopes=json.has("scope")?parseScopes(json.optString("scope","")):java.util.Collections.emptySet();
        Set<String> scopes=returnedScopes.isEmpty()?old.scopes:returnedScopes;
        String refresh=rotatedRefresh.isEmpty()?old.refreshToken:rotatedRefresh;
        String returnedType=json.optString("token_type","").trim();
        String tokenType=returnedType.isEmpty()?old.tokenType:returnedType;
        long expiresAt=System.currentTimeMillis()+expiresIn*1000L;
        String refreshedIdToken=json.optString("id_token","").trim();
        JSONObject updatedIdentity=memoryIdentity;
        if(!refreshedIdToken.isEmpty()) {
            try {updatedIdentity=verifyRefreshedIdToken(refreshedIdToken,old.clientId,old.subject);}
            catch(Exception e) {throw new RefreshFailure(SiwcModels.TOKEN_REFRESH_TEMPORARY,"The refreshed identity token could not be validated.");}
        }
        String idToken=refreshedIdToken.isEmpty()?old.idToken:refreshedIdToken;
        String name=updatedIdentity==null?old.name:updatedIdentity.optString("name",old.name);
        String email=updatedIdentity==null?old.email:updatedIdentity.optString("email",old.email);
        SiwcCredentials updated=new SiwcCredentials(access,refresh,idToken,tokenType,expiresAt,earliest,
                scopes,old.clientId,old.hostId,old.subject,name,email,System.currentTimeMillis());
        if(sessionGeneration.get()!=generation||memoryCredentials!=old)
            throw new RefreshFailure(SiwcModels.NOT_AUTHENTICATED,"The SIWC session changed during token refresh.");
        try {credentialStore.saveCredentials(updated);}
        catch(Exception e) {
            recordDebugEvent("credentials_persistence",debugDetails("succeeded",false,
                    "credential_generation",credentialGeneration.get()));
            throw new RefreshFailure(SiwcModels.STORAGE_ERROR,"Could not securely save the refreshed SIWC session.");
        }
        recordDebugEvent("credentials_persistence",debugDetails("succeeded",true,
                "credential_generation",credentialGeneration.get()+1));
        synchronized(sessionStateLock) {
            if(sessionGeneration.get()!=generation)throw new RefreshFailure(SiwcModels.NOT_AUTHENTICATED,"The SIWC session changed during token refresh.");
            memoryCredentials=updated;
            memoryTokens=new SiwcModels.TokenResponse(updated.accessToken,updated.refreshToken,updated.idToken,
                    updated.tokenType,updated.scopes,updated.expiresAt,updated.earliestRefreshAt);
            if(updatedIdentity!=null)memoryIdentity=updatedIdentity;
            credentialGeneration.incrementAndGet();
        }
        return updated;
    }

    static JSONObject executeRefreshRequest(OkHttpClient client,String endpoint,String clientId,String refreshToken)
            throws RefreshFailure {
        RequestBody body=new FormBody.Builder().add("grant_type","refresh_token").add("client_id",clientId)
                .add("refresh_token",refreshToken).add("resource",SiwcModels.RESOURCE).build();
        try(Response response=client.newCall(new Request.Builder().url(endpoint).post(body).build()).execute()) {
            String responseBody=response.body()==null?"":response.body().string();
            if(!response.isSuccessful()) {
                String error="";try{error=new JSONObject(responseBody).optString("error","");}catch(Exception ignored){}
                if(isInvalidRefreshError(error))throw new RefreshFailure(SiwcModels.REAUTH_REQUIRED,"The SIWC session expired. Sign in again.");
                if("invalid_client".equals(error))throw new RefreshFailure(SiwcModels.CLIENT_CONFIGURATION_ERROR,"The SIWC client configuration is invalid.");
                throw new RefreshFailure(SiwcModels.TOKEN_REFRESH_TEMPORARY,"The SIWC session could not be refreshed.");
            }
            try{return new JSONObject(responseBody);}catch(Exception e){throw new RefreshFailure(SiwcModels.TOKEN_REFRESH_TEMPORARY,"The token service returned an invalid response.");}
        } catch(RefreshFailure failure){throw failure;}
        catch(IOException e){throw new RefreshFailure(SiwcModels.TOKEN_REFRESH_TEMPORARY,"A network error interrupted token refresh.");}
    }

    private static boolean isInvalidRefreshError(String error) {
        return "invalid_grant".equals(error)||"invalid_refresh_token".equals(error)||"token_expired".equals(error)
                ||"refresh_token_expired".equals(error)||"refresh_token_invalidated".equals(error)||"refresh_token_reused".equals(error);
    }

    static long parseEarliestRefreshAt(Object value) {
        if(value instanceof Number) {long n=((Number)value).longValue();return n>0&&n<100000000000L?n*1000L:n;}
        if(value instanceof String) {
            String s=((String)value).trim(); if(s.isEmpty())return 0;
            try {long n=Long.parseLong(s);return n>0&&n<100000000000L?n*1000L:n;} catch(NumberFormatException ignored) {}
            try {java.text.SimpleDateFormat f=new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSSX",java.util.Locale.US); f.setLenient(false);return f.parse(s).getTime();}
            catch(Exception ignored) {try {java.text.SimpleDateFormat f=new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ssX",java.util.Locale.US);f.setLenient(false);return f.parse(s).getTime();}catch(Exception ignoredAgain){return 0;}}
        }
        return 0;
    }

    static final class RefreshFailure extends Exception {
        final String code;
        RefreshFailure(String code,String message){super(message);this.code=code;}
    }

    void getAvailableModels(Promise promise) {
        try {
            modelsExecutor.execute(() -> {
                long requestGeneration=sessionGeneration.get();
                try {
                    AccessSnapshot access=getUsableAccessToken("models");
                    AtomicInteger apiAttempt=new AtomicInteger();
                    List<SiwcModels.AvailableModel> models=runWithOneUnauthorizedRetry(access.accessToken,
                            token -> {int n=apiAttempt.incrementAndGet();recordApiRequest("models",n==1?access.generation:credentialGeneration.get(),n);return fetchAvailableModels(http,SiwcModels.MODELS_URL,token);},
                            () -> refreshAfterUnauthorized(access.credentials));
                    if(sessionGeneration.get()!=requestGeneration)throw new RefreshFailure(SiwcModels.NOT_AUTHENTICATED,"The SIWC session changed during the request.");
                    WritableArray result = Arguments.createArray();
                    for (SiwcModels.AvailableModel model : models) {
                        WritableMap item = Arguments.createMap();
                        item.putString("slug", model.slug);
                        item.putString("displayName", model.displayName);
                        result.pushMap(item);
                    }
                    promise.resolve(result);
                } catch(RefreshFailure failure) {
                    promise.reject(failure.code,failure.getMessage());
                } catch (ApiFailure failure) {
                    promise.reject(failure.code, failure.getMessage());
                }
            });
        } catch (RuntimeException rejected) {
            promise.reject(SiwcModels.REQUEST_FAILED, "The model list request could not be started.");
        }
    }

    static List<SiwcModels.AvailableModel> fetchAvailableModels(
            OkHttpClient client, String endpoint, String accessToken) throws ModelListFailure {
        if (accessToken == null || accessToken.trim().isEmpty()) {
            throw new ModelListFailure(SiwcModels.NOT_AUTHENTICATED,
                    "Sign in before requesting the available models.");
        }
        try {
            Request request = new Request.Builder().url(endpoint)
                    .header("Authorization", "Bearer " + accessToken)
                    .get()
                    .build();
            try (Response response = client.newCall(request).execute()) {
                String body = response.body() == null ? "" : response.body().string();
                if (!response.isSuccessful()) {
                    throw new ModelListFailure(SiwcModels.API_ERROR,
                            "Models API returned HTTP " + response.code() + ".",response.code());
                }
                final JSONObject root;
                try {
                    root = new JSONObject(body);
                } catch (Exception malformedJson) {
                    throw new ModelListFailure(SiwcModels.INVALID_RESPONSE,
                            "The models API returned invalid JSON.");
                }
                JSONArray models = root.optJSONArray("models");
                if (models == null) {
                    throw new ModelListFailure(SiwcModels.INVALID_RESPONSE,
                            "The models API response did not contain a models array.");
                }
                List<SiwcModels.AvailableModel> result = new ArrayList<>();
                for (int i = 0; i < models.length(); i++) {
                    JSONObject model = models.optJSONObject(i);
                    if (model == null || !(model.opt("visibility") instanceof String)
                            || !"list".equals(model.optString("visibility"))) continue;
                    Object slug = model.opt("slug");
                    Object displayName = model.opt("display_name");
                    if (!(slug instanceof String) || ((String) slug).trim().isEmpty()
                            || !(displayName instanceof String) || ((String) displayName).trim().isEmpty()) continue;
                    result.add(new SiwcModels.AvailableModel((String) slug, (String) displayName));
                }
                return result;
            }
        } catch (ModelListFailure failure) {
            throw failure;
        } catch (IOException networkError) {
            throw new ModelListFailure(SiwcModels.NETWORK_ERROR,
                    "A network error interrupted the models request.");
        } catch (Exception failure) {
            throw new ModelListFailure(SiwcModels.REQUEST_FAILED,
                    "The available models request could not be completed.");
        }
    }

    static class ApiFailure extends Exception {
        final String code; final int httpStatus;
        ApiFailure(String code,String message,int httpStatus){super(message);this.code=code;this.httpStatus=httpStatus;}
    }

    static final class ModelListFailure extends ApiFailure {
        ModelListFailure(String code, String message) {this(code,message,0);}
        ModelListFailure(String code, String message,int httpStatus) {
            super(code,message,httpStatus);
        }
    }

    void sendPrompt(String prompt, String model, Promise promise) {
        try {
            promptExecutor.execute(() -> {
                long requestGeneration=sessionGeneration.get();
                try {
                    AccessSnapshot access=getUsableAccessToken("responses");
                    AtomicInteger apiAttempt=new AtomicInteger();
                    String text=runWithOneUnauthorizedRetry(access.accessToken,
                            token -> {int n=apiAttempt.incrementAndGet();recordApiRequest("responses",n==1?access.generation:credentialGeneration.get(),n);return executePrompt(http,RESPONSES_URL,token,model,prompt);},
                            () -> refreshAfterUnauthorized(access.credentials));
                    if(sessionGeneration.get()!=requestGeneration)throw new RefreshFailure(SiwcModels.NOT_AUTHENTICATED,"The SIWC session changed during the request.");
                    WritableMap result = Arguments.createMap();
                    result.putString("text", text);
                    promise.resolve(result);
                } catch(RefreshFailure failure) {
                    promise.reject(failure.code,failure.getMessage());
                } catch (ApiFailure failure) {
                    android.util.Log.w("SiwcOAuthManager", "Responses API request failed: "
                            + failure.code + " - " + failure.getMessage());
                    promise.reject(failure.code, failure.getMessage());
                }
            });
        } catch (RuntimeException rejected) {
            promise.reject(SiwcModels.REQUEST_FAILED, "The prompt request could not be started.");
        }
    }

    void addStreamListener() { listenerCount.incrementAndGet(); }

    void removeStreamListeners(double count) {
        int remove=(int)Math.max(0,Math.ceil(count));
        listenerCount.updateAndGet(current -> Math.max(0,current-remove));
    }

    void sendPromptStream(String prompt,String model,String requestId,Promise promise) {
        if(prompt==null||prompt.trim().isEmpty()) {promise.reject(SiwcModels.INVALID_PROMPT,"Prompt must not be empty.");return;}
        if(model==null||!model.matches("[A-Za-z0-9][A-Za-z0-9._:-]{0,127}")) {promise.reject(SiwcModels.INVALID_MODEL,"A valid model name is required.");return;}
        if(requestId==null||requestId.trim().isEmpty()) {promise.reject(SiwcModels.INVALID_PROMPT,"A stream request ID is required.");return;}
        try {
            streamingExecutor.execute(() -> {
                long requestGeneration=sessionGeneration.get();
                try {
                    AccessSnapshot access=getUsableAccessToken("responses_stream");
                    AtomicInteger apiAttempt=new AtomicInteger();
                    Response response=runWithOneUnauthorizedRetry(access.accessToken,
                            token -> {
                                int n=apiAttempt.incrementAndGet();
                                recordApiRequest("responses_stream",n==1?access.generation:credentialGeneration.get(),n);
                                return executePromptStreamRequest(http,RESPONSES_URL,token,model,prompt);
                            },
                            () -> refreshAfterUnauthorized(access.credentials));
                    String text;
                    try(Response openResponse=response) {
                        if(openResponse.body()==null)throw new PromptFailure(SiwcModels.INVALID_RESPONSE,"The model returned an empty response stream.");
                        try(InputStreamReader reader=new InputStreamReader(openResponse.body().byteStream(),StandardCharsets.UTF_8)) {
                            text=SiwcResponseStream.read(reader,requestId,this::emitStreamDelta);
                        } catch(SiwcResponseStream.StreamFailure failure) {
                            throw new PromptFailure(failure.code,failure.getMessage());
                        }
                    }
                    if(sessionGeneration.get()!=requestGeneration)throw new RefreshFailure(SiwcModels.NOT_AUTHENTICATED,"The SIWC session changed during the request.");
                    WritableMap result=Arguments.createMap();result.putString("text",text);promise.resolve(result);
                } catch(RefreshFailure failure) {
                    promise.reject(failure.code,failure.getMessage());
                } catch(ApiFailure failure) {
                    promise.reject(failure.code,failure.getMessage());
                } catch(Exception failure) {
                    promise.reject(SiwcModels.REQUEST_FAILED,"The streaming response could not be completed.");
                }
            });
        } catch(RuntimeException rejected) {
            promise.reject(SiwcModels.REQUEST_FAILED,"The streaming request could not be started.");
        }
    }

    private void emitStreamDelta(String requestId,String delta) {
        if(listenerCount.get()<=0||reactContext==null||!reactContext.hasActiveCatalystInstance())return;
        WritableMap event=Arguments.createMap();
        event.putString("requestId",requestId);
        event.putString("type","response.output_text.delta");
        event.putString("delta",delta);
        reactContext.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class).emit("siwcStreamEvent",event);
    }

    static Response executePromptStreamRequest(OkHttpClient client,String endpoint,String accessToken,
                                                String model,String prompt) throws PromptFailure {
        if(prompt==null||prompt.trim().isEmpty())throw new PromptFailure(SiwcModels.INVALID_PROMPT,"Prompt must not be empty.");
        if(model==null||!model.matches("[A-Za-z0-9][A-Za-z0-9._:-]{0,127}"))throw new PromptFailure(SiwcModels.INVALID_MODEL,"A valid model name is required.");
        if(accessToken==null||accessToken.trim().isEmpty())throw new PromptFailure(SiwcModels.NOT_AUTHENTICATED,"Sign in before sending a prompt.");
        try {
            JSONObject body=new JSONObject();body.put("model",model);
            JSONArray input=new JSONArray();input.put(new JSONObject().put("role","user").put("content",prompt));
            body.put("input",input);body.put("store",false);body.put("stream",true);
            Request request=new Request.Builder().url(endpoint).header("Authorization","Bearer "+accessToken)
                    .header("Content-Type","application/json").header("Accept","text/event-stream")
                    .post(RequestBody.create(MediaType.parse("application/json"),body.toString().getBytes(StandardCharsets.UTF_8))).build();
            OkHttpClient streamingClient=client.newBuilder().readTimeout(STREAM_READ_TIMEOUT_SECONDS,TimeUnit.SECONDS).build();
            Response response=streamingClient.newCall(request).execute();
            if(!response.isSuccessful()) {
                String errorBody="";
                try {errorBody=response.body()==null?"":response.body().string();}
                catch(IOException ignored) { /* Preserve the HTTP status as the controlled error. */ }
                int status=response.code();response.close();
                throw new PromptFailure(SiwcModels.API_ERROR,extractApiError(errorBody,status),status);
            }
            return response;
        } catch(PromptFailure failure) {throw failure;}
        catch(IOException networkError) {throw new PromptFailure(SiwcModels.NETWORK_ERROR,"A network error interrupted the streaming request.");}
        catch(Exception failure) {throw new PromptFailure(SiwcModels.REQUEST_FAILED,"The streaming request could not be completed.");}
    }

    static String executePrompt(OkHttpClient client, String endpoint, String accessToken,
                                String model, String prompt) throws PromptFailure {
        if (prompt == null || prompt.trim().isEmpty())
            throw new PromptFailure(SiwcModels.INVALID_PROMPT, "Prompt must not be empty.");
        if (model == null || !model.matches("[A-Za-z0-9][A-Za-z0-9._:-]{0,127}"))
            throw new PromptFailure(SiwcModels.INVALID_MODEL, "A valid model name is required.");
        if (accessToken == null || accessToken.trim().isEmpty())
            throw new PromptFailure(SiwcModels.NOT_AUTHENTICATED, "Sign in before sending a prompt.");

        try {
            JSONObject body = new JSONObject();
            body.put("model", model);
            JSONArray input = new JSONArray();
            input.put(new JSONObject().put("role", "user").put("content", prompt));
            body.put("input", input);
            body.put("store", false);
            body.put("stream", true);
            Request request = new Request.Builder().url(endpoint)
                    .header("Authorization", "Bearer " + accessToken)
                    .header("Content-Type", "application/json")
                    .post(RequestBody.create(JSON_MEDIA_TYPE, body.toString()))
                    .build();
            try (Response response = client.newCall(request).execute()) {
                String responseBody = response.body() == null ? "" : response.body().string();
                if (!response.isSuccessful()) {
                    throw new PromptFailure(SiwcModels.API_ERROR,
                            extractApiError(responseBody, response.code()),response.code());
                }
                return extractResponseStream(responseBody);
            }
        } catch (PromptFailure failure) {
            throw failure;
        } catch (IOException networkError) {
            throw new PromptFailure(SiwcModels.NETWORK_ERROR,
                    "A network error interrupted the prompt request.");
        } catch (Exception failure) {
            throw new PromptFailure(SiwcModels.REQUEST_FAILED,
                    "The prompt request could not be completed.");
        }
    }

    static String extractResponseStream(String eventStream) throws PromptFailure {
        StringBuilder outputText = new StringBuilder();
        boolean completed = false;
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(
                new java.io.ByteArrayInputStream(eventStream.getBytes(StandardCharsets.UTF_8)),
                StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (!line.startsWith("data:")) continue;
                String data = line.substring("data:".length()).trim();
                if (data.isEmpty() || "[DONE]".equals(data)) continue;
                final JSONObject event;
                try {
                    event = new JSONObject(data);
                } catch (Exception invalidEvent) {
                    throw new PromptFailure(SiwcModels.INVALID_RESPONSE,
                            "The model returned an invalid response event.");
                }
                String type = event.optString("type", "");
                if ("response.output_text.delta".equals(type)) {
                    outputText.append(event.optString("delta", ""));
                } else if ("response.failed".equals(type)) {
                    JSONObject response = event.optJSONObject("response");
                    throw new PromptFailure(SiwcModels.API_ERROR, response == null
                            ? "The model request failed."
                            : extractResponseError(response, "The model request failed."));
                } else if ("response.incomplete".equals(type)) {
                    throw new PromptFailure(SiwcModels.REQUEST_FAILED,
                            "The model response was incomplete.");
                } else if ("response.completed".equals(type)) {
                    completed = true;
                    if (outputText.length() == 0) {
                        JSONObject response = event.optJSONObject("response");
                        if (response != null) {
                            try {
                                outputText.append(extractResponseText(response.toString()));
                            } catch (PromptFailure ignored) {
                                // The final response can legitimately contain no text;
                                // report that consistently after consuming the stream.
                            }
                        }
                    }
                }
            }
        } catch (PromptFailure failure) {
            throw failure;
        } catch (IOException failure) {
            throw new PromptFailure(SiwcModels.NETWORK_ERROR,
                    "A network error interrupted the prompt response.");
        }
        if (!completed)
            throw new PromptFailure(SiwcModels.INVALID_RESPONSE,
                    "The model response stream ended before completion.");
        if (outputText.length() == 0)
            throw new PromptFailure(SiwcModels.INVALID_RESPONSE,
                    "The model response did not contain any output text.");
        return outputText.toString();
    }

    static String extractResponseText(String responseBody) throws PromptFailure {
        try {
            JSONObject response = new JSONObject(responseBody);
            String status = response.optString("status", "");
            if (!status.isEmpty() && !"completed".equals(status)) {
                throw new PromptFailure(SiwcModels.REQUEST_FAILED,
                        extractResponseError(response, "The model response did not complete successfully."));
            }
            if (response.has("error") && !response.isNull("error")) {
                throw new PromptFailure(SiwcModels.REQUEST_FAILED,
                        extractResponseError(response, "The model request failed."));
            }
            StringBuilder result = new StringBuilder();
            JSONArray output = response.optJSONArray("output");
            if (output != null) {
                for (int i = 0; i < output.length(); i++) {
                    JSONObject item = output.optJSONObject(i);
                    if (item == null || !"message".equals(item.optString("type"))) continue;
                    JSONArray content = item.optJSONArray("content");
                    if (content == null) continue;
                    for (int j = 0; j < content.length(); j++) {
                        JSONObject part = content.optJSONObject(j);
                        if (part != null && "output_text".equals(part.optString("type"))) {
                            String text = part.optString("text", "");
                            if (!text.isEmpty()) {
                                if (result.length() > 0) result.append('\n');
                                result.append(text);
                            }
                        }
                    }
                }
            }
            if (result.length() == 0)
                throw new PromptFailure(SiwcModels.INVALID_RESPONSE,
                        "The model response did not contain any output text.");
            return result.toString();
        } catch (PromptFailure failure) {
            throw failure;
        } catch (Exception invalidJson) {
            throw new PromptFailure(SiwcModels.INVALID_RESPONSE,
                    "The model returned an invalid response.");
        }
    }

    private static String extractApiError(String body, int statusCode) {
        String fallback = "OpenAI API returned HTTP " + statusCode + ".";
        try {
            JSONObject response = new JSONObject(body);
            return extractResponseError(response, fallback);
        } catch (Exception ignored) {
            return fallback;
        }
    }

    private static String extractResponseError(JSONObject response, String fallback) {
        JSONObject error = response.optJSONObject("error");
        if (error == null) return fallback;
        String message = error.optString("message", "").trim();
        if (message.isEmpty()) return fallback;
        return message.length() > 500 ? message.substring(0, 500) : message;
    }

    static final class PromptFailure extends ApiFailure {
        PromptFailure(String code, String message) {
            this(code,message,0);
        }
        PromptFailure(String code,String message,int httpStatus) {
            super(code,message,httpStatus);
        }
    }

    void signOut(Promise promise) {
        synchronized (attempts) {
            SiwcAttemptState.Attempt cancelled = attempts.cancelActive(SiwcModels.AUTH_CANCELLED, "Sign-in was cancelled.");
            if (cancelled != null && cancelled.callbackServer != null) cancelled.callbackServer.close();
            sessionGeneration.incrementAndGet();
            synchronized(sessionStateLock) {memoryTokens=null;memoryIdentity=null;memoryCredentials=null;}
        }
        try { executor.execute(() -> {
            synchronized(refreshLock) {
                try { credentialStore.clearCredentials(); }
                catch(Exception e) { promise.reject(SiwcModels.STORAGE_ERROR,"Could not clear the saved SIWC session."); return; }
            }
            if(clearPendingTransaction()) promise.resolve(null);
            else promise.reject(SiwcModels.STORAGE_ERROR,"Could not clear the pending sign-in.");
        }); } catch(RuntimeException e) { promise.reject(SiwcModels.STORAGE_ERROR,"Could not clear the saved SIWC session."); }
    }

    void onReactContextDestroyed() {
        synchronized (attempts) {
            SiwcAttemptState.Attempt cancelled = attempts.cancelActive(SiwcModels.AUTH_FAILED,
                    "Sign-in was interrupted. Please try again.");
            if (cancelled != null && cancelled.callbackServer != null) cancelled.callbackServer.close();
            clearPendingTransaction();
            sessionGeneration.incrementAndGet();
            synchronized(sessionStateLock) {memoryTokens=null;memoryIdentity=null;memoryCredentials=null;}
        }
        executor.shutdownNow();
        promptExecutor.shutdownNow();
        modelsExecutor.shutdownNow();
        streamingExecutor.shutdownNow();
    }

    private static String safeErrorMessage(String code) {
        if (SiwcModels.AUTH_CANCELLED.equals(code)) return "Sign-in was cancelled.";
        if (SiwcModels.INVALID_STATE.equals(code)) return "The authorization response was rejected.";
        if (SiwcModels.CALLBACK_TIMEOUT.equals(code)) return "Sign-in timed out. Please try again.";
        if (SiwcModels.TOKEN_EXCHANGE_FAILED.equals(code)) return "Token exchange failed.";
        return "Sign-in could not be completed.";
    }

    static final class OAuthFailure extends Exception {
        final String code;
        OAuthFailure(String code, String message) { super(message); this.code = code; }
    }
}
