package com.speechtrainerai.siwc;

import static org.junit.Assert.*;

import okhttp3.OkHttpClient;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;
import org.junit.Test;

import java.util.List;

public class SiwcAvailableModelsTest {
    private interface ModelCall {
        List<SiwcModels.AvailableModel> run() throws Exception;
    }

    private static void assertError(String expectedCode, ModelCall call) throws Exception {
        try {
            call.run();
            fail("Expected model list error " + expectedCode);
        } catch (SiwcOAuthManager.ModelListFailure failure) {
            assertEquals(expectedCode, failure.code);
            assertNotNull(failure.getMessage());
            assertFalse(failure.getMessage().contains("unit-test-access-token"));
        }
    }

    @Test public void returnsVisibleModelsInServerOrderAndSkipsInvalidEntries() throws Exception {
        try (MockWebServer server = new MockWebServer()) {
            server.enqueue(new MockResponse().setResponseCode(200).setHeader("Content-Type", "application/json")
                    .setBody("{\"models\":["
                            + "{\"slug\":\"model-b\",\"display_name\":\"Model B\",\"visibility\":\"list\"},"
                            + "{\"slug\":\"hidden\",\"display_name\":\"Hidden\",\"visibility\":\"private\"},"
                            + "{\"slug\":\"model-a\",\"display_name\":\"Model A\",\"visibility\":\"list\"},"
                            + "{\"display_name\":\"No slug\",\"visibility\":\"list\"},"
                            + "{\"slug\":\"wrong-name-type\",\"display_name\":7,\"visibility\":\"list\"},"
                            + "{\"slug\":\"\",\"display_name\":\"Empty slug\",\"visibility\":\"list\"},"
                            + "{\"slug\":\"wrong-visibility-type\",\"display_name\":\"Wrong\",\"visibility\":7},"
                            + "null]}"));
            server.start();

            List<SiwcModels.AvailableModel> models = SiwcOAuthManager.fetchAvailableModels(
                    new OkHttpClient(), server.url("/v1/models").toString(), "unit-test-access-token");

            assertEquals(2, models.size());
            assertEquals("model-b", models.get(0).slug);
            assertEquals("Model B", models.get(0).displayName);
            assertEquals("model-a", models.get(1).slug);
            assertEquals("Model A", models.get(1).displayName);

            RecordedRequest request = server.takeRequest();
            assertEquals("GET", request.getMethod());
            assertEquals("/v1/models", request.getPath());
            assertEquals("Bearer unit-test-access-token", request.getHeader("Authorization"));
        }
    }

    @Test public void missingAuthorizationIsRejectedWithoutHttpRequest() throws Exception {
        try (MockWebServer server = new MockWebServer()) {
            server.start();
            assertError(SiwcModels.NOT_AUTHENTICATED, () -> SiwcOAuthManager.fetchAvailableModels(
                    new OkHttpClient(), server.url("/v1/models").toString(), null));
            assertEquals(0, server.getRequestCount());
        }
    }

    @Test public void httpErrorsAreNotConvertedToEmptyModelLists() throws Exception {
        try (MockWebServer server = new MockWebServer()) {
            server.enqueue(new MockResponse().setResponseCode(403).setBody("{\"error\":\"forbidden\"}"));
            server.start();
            assertError(SiwcModels.API_ERROR, () -> SiwcOAuthManager.fetchAvailableModels(
                    new OkHttpClient(), server.url("/v1/models").toString(), "unit-test-access-token"));
        }
    }

    @Test public void invalidJsonOrMissingModelsArrayReturnsInvalidResponse() throws Exception {
        try (MockWebServer server = new MockWebServer()) {
            server.enqueue(new MockResponse().setResponseCode(200).setBody("not-json"));
            server.enqueue(new MockResponse().setResponseCode(200).setBody("{\"data\":[]}"));
            server.start();
            String endpoint = server.url("/v1/models").toString();
            assertError(SiwcModels.INVALID_RESPONSE, () -> SiwcOAuthManager.fetchAvailableModels(
                    new OkHttpClient(), endpoint, "unit-test-access-token"));
            assertError(SiwcModels.INVALID_RESPONSE, () -> SiwcOAuthManager.fetchAvailableModels(
                    new OkHttpClient(), endpoint, "unit-test-access-token"));
        }
    }

    @Test public void networkFailureReturnsNetworkError() throws Exception {
        MockWebServer server = new MockWebServer();
        server.start();
        String endpoint = server.url("/v1/models").toString();
        server.shutdown();

        assertError(SiwcModels.NETWORK_ERROR, () -> SiwcOAuthManager.fetchAvailableModels(
                new OkHttpClient(), endpoint, "unit-test-access-token"));
    }
}
