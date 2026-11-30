package com.speechtrainerai.siwc;

import java.util.Collections;
import java.util.HashSet;
import java.util.Set;

final class SiwcModels {
    static final String AUTH_CANCELLED = "AUTH_CANCELLED";
    static final String AUTH_FAILED = "AUTH_FAILED";
    static final String INVALID_STATE = "INVALID_STATE";
    static final String TOKEN_EXCHANGE_FAILED = "TOKEN_EXCHANGE_FAILED";
    static final String ID_TOKEN_INVALID = "ID_TOKEN_INVALID";
    static final String REQUIRED_SCOPE_MISSING = "REQUIRED_SCOPE_MISSING";
    static final String CALLBACK_TIMEOUT = "CALLBACK_TIMEOUT";
    static final String CALLBACK_SERVER_ERROR = "CALLBACK_SERVER_ERROR";
    static final String NETWORK_ERROR = "NETWORK_ERROR";
    static final String STORAGE_ERROR = "STORAGE_ERROR";
    static final String ACCOUNT_MISMATCH = "ACCOUNT_MISMATCH";
    static final String NOT_AUTHENTICATED = "NOT_AUTHENTICATED";
    static final String INVALID_PROMPT = "INVALID_PROMPT";
    static final String INVALID_MODEL = "INVALID_MODEL";
    static final String API_ERROR = "API_ERROR";
    static final String INVALID_RESPONSE = "INVALID_RESPONSE";
    static final String INCOMPLETE_RESPONSE = "INCOMPLETE_RESPONSE";
    static final String REQUEST_FAILED = "REQUEST_FAILED";
    static final String REAUTH_REQUIRED = "REAUTH_REQUIRED";
    static final String TOKEN_REFRESH_TEMPORARY = "TOKEN_REFRESH_TEMPORARY";
    static final String CLIENT_CONFIGURATION_ERROR = "CLIENT_CONFIGURATION_ERROR";

    static final String RESOURCE = "https://api.openai.com/v1";
    static final String MODELS_URL = RESOURCE + "/models";
    static final String AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
    static final String TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
    static final String DISCOVERY_URL = "https://auth.openai.com/.well-known/openid-configuration";
    static final String CALLBACK_PATH = "/auth/callback";
    static final Set<String> REQUIRED_SCOPES;

    static {
        Set<String> scopes = new HashSet<>();
        Collections.addAll(scopes, "openid", "profile", "email", "offline_access",
                "resource.invoke", "chatgpt.tokens.use.direct");
        REQUIRED_SCOPES = Collections.unmodifiableSet(scopes);
    }

    static final class OAuthTransaction {
        final String state;
        final String nonce;
        final String verifier;
        final String redirectUri;
        final String clientId;
        final boolean newRegistration;

        OAuthTransaction(String state, String nonce, String verifier, String redirectUri,
                         String clientId, boolean newRegistration) {
            this.state = state;
            this.nonce = nonce;
            this.verifier = verifier;
            this.redirectUri = redirectUri;
            this.clientId = clientId;
            this.newRegistration = newRegistration;
        }
    }

    static final class Callback {
        final String code;
        final String clientId;

        Callback(String code, String clientId) {
            this.code = code;
            this.clientId = clientId;
        }
    }

    static final class TokenResponse {
        final String accessToken;
        final String refreshToken;
        final String idToken;
        final String tokenType;
        final Set<String> scopes;
        final long expiresAt;
        final long earliestRefreshAt;

        TokenResponse(String accessToken, String refreshToken, String idToken, String tokenType,
                      Set<String> scopes, long expiresAt, long earliestRefreshAt) {
            this.accessToken = accessToken;
            this.refreshToken = refreshToken;
            this.idToken = idToken;
            this.tokenType = tokenType;
            this.scopes = scopes;
            this.expiresAt = expiresAt;
            this.earliestRefreshAt = earliestRefreshAt;
        }
    }

    static final class AvailableModel {
        final String slug;
        final String displayName;

        AvailableModel(String slug, String displayName) {
            this.slug = slug;
            this.displayName = displayName;
        }
    }

    private SiwcModels() {}
}
