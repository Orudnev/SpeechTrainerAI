package com.speechtrainerai.siwc;

import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;

import androidx.browser.customtabs.CustomTabsIntent;

import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.WritableArray;
import com.facebook.react.bridge.WritableMap;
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
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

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

    private final Context appContext;
    private final SharedPreferences prefs;
    private final SiwcCredentialStore credentialStore;
    private final OkHttpClient http;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final ExecutorService promptExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService modelsExecutor = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final SiwcAttemptState attempts = new SiwcAttemptState();
    private volatile SiwcModels.TokenResponse memoryTokens;
    private volatile JSONObject memoryIdentity;

    SiwcOAuthManager(Context context) {
        appContext = context.getApplicationContext();
        prefs = appContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        credentialStore = new SiwcCredentialStore(appContext);
        http = new OkHttpClient.Builder().build();
        executor.execute(this::restoreCredentials);
    }

    private void restoreCredentials() {
        try {
            SiwcCredentials c=credentialStore.loadCredentials(); if(c==null)return;
            String registered=prefs.getString(CLIENT_ID,null), host=prefs.getString(HOST_ID,null);
            if(!c.clientId.equals(registered)||!c.hostId.equals(host)) return;
            String subjectKey=subjectKey(c.clientId);
            String registeredSubject=prefs.getString(subjectKey,null);
            if(registeredSubject==null||!identityMatches(registeredSubject,c.subject))return;
            JSONObject identity=new JSONObject(); identity.put("sub",c.subject); identity.put("id_token",c.idToken);
            if(c.name!=null)identity.put("name",c.name); if(c.email!=null)identity.put("email",c.email);
            memoryTokens=new SiwcModels.TokenResponse(c.accessToken,c.refreshToken,c.idToken,c.tokenType,c.scopes,c.expiresAt);
            memoryIdentity=identity;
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
                    tokens.tokenType,tokens.expiresAt,tokens.scopes,issuedClientId,getExtAgentHostId(),subject,
                    identity.optString("name",null),identity.optString("email",null),System.currentTimeMillis());
            try { credentialStore.saveCredentials(credentials); }
            catch(Exception storageError) { throw new OAuthFailure(SiwcModels.STORAGE_ERROR,"Could not securely save the SIWC session."); }
            WritableMap result = createSignInResult(identity, tokens.scopes);
            if (!attempts.runIfCurrent(attempt, () -> {
                memoryTokens = tokens;
                memoryIdentity = identity;
            })) return;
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
                    System.currentTimeMillis() + expires * 1000L);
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

    void getConnectionStatus(Promise promise) {
        try { executor.execute(() -> promise.resolve(connectionStatus())); }
        catch(RuntimeException e) { promise.reject(SiwcModels.STORAGE_ERROR,"Could not read the SIWC connection state."); }
    }

    void getAvailableModels(Promise promise) {
        try {
            modelsExecutor.execute(() -> {
                SiwcModels.TokenResponse tokens = memoryTokens;
                if (tokens == null || tokens.accessToken == null || tokens.accessToken.trim().isEmpty()
                        || tokens.expiresAt <= System.currentTimeMillis()) {
                    promise.reject(SiwcModels.NOT_AUTHENTICATED,
                            "Sign in before requesting the available models.");
                    return;
                }
                try {
                    List<SiwcModels.AvailableModel> models = fetchAvailableModels(
                            http, SiwcModels.MODELS_URL, tokens.accessToken);
                    WritableArray result = Arguments.createArray();
                    for (SiwcModels.AvailableModel model : models) {
                        WritableMap item = Arguments.createMap();
                        item.putString("slug", model.slug);
                        item.putString("displayName", model.displayName);
                        result.pushMap(item);
                    }
                    promise.resolve(result);
                } catch (ModelListFailure failure) {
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
                            "Models API returned HTTP " + response.code() + ".");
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

    static final class ModelListFailure extends Exception {
        final String code;
        ModelListFailure(String code, String message) {
            super(message);
            this.code = code;
        }
    }

    void sendPrompt(String prompt, String model, Promise promise) {
        try {
            promptExecutor.execute(() -> {
                SiwcModels.TokenResponse tokens = memoryTokens;
                if (tokens == null || tokens.accessToken == null || tokens.accessToken.trim().isEmpty()
                        || tokens.expiresAt <= System.currentTimeMillis()) {
                    promise.reject(SiwcModels.NOT_AUTHENTICATED,
                            "Sign in before sending a prompt; the access token is unavailable or expired.");
                    return;
                }
                try {
                    String text = executePrompt(http, RESPONSES_URL, tokens.accessToken, model, prompt);
                    WritableMap result = Arguments.createMap();
                    result.putString("text", text);
                    promise.resolve(result);
                } catch (PromptFailure failure) {
                    android.util.Log.w("SiwcOAuthManager", "Responses API request failed: "
                            + failure.code + " - " + failure.getMessage());
                    promise.reject(failure.code, failure.getMessage());
                }
            });
        } catch (RuntimeException rejected) {
            promise.reject(SiwcModels.REQUEST_FAILED, "The prompt request could not be started.");
        }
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
                            extractApiError(responseBody, response.code()));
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

    static final class PromptFailure extends Exception {
        final String code;
        PromptFailure(String code, String message) {
            super(message);
            this.code = code;
        }
    }

    void signOut(Promise promise) {
        synchronized (attempts) {
            SiwcAttemptState.Attempt cancelled = attempts.cancelActive(SiwcModels.AUTH_CANCELLED, "Sign-in was cancelled.");
            if (cancelled != null && cancelled.callbackServer != null) cancelled.callbackServer.close();
            memoryTokens = null;
            memoryIdentity = null;
        }
        try { executor.execute(() -> {
            try { credentialStore.clearCredentials(); }
            catch(Exception e) { promise.reject(SiwcModels.STORAGE_ERROR,"Could not clear the saved SIWC session."); return; }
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
            memoryTokens = null;
            memoryIdentity = null;
        }
        executor.shutdownNow();
        promptExecutor.shutdownNow();
        modelsExecutor.shutdownNow();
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
