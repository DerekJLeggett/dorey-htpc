package com.thedorey.api;

import io.restassured.RestAssured;
import io.restassured.http.ContentType;
import io.restassured.response.Response;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;

import static io.restassured.RestAssured.given;
import static org.hamcrest.Matchers.*;
import static org.junit.jupiter.api.Assertions.*;

/**
 * Contract and security tests for the live LAN gateway.
 *
 * The target comes from -Dapi.base or THEDOREY_API_BASE (default
 * http://127.0.0.1:8780). If no gateway answers, the class is skipped:
 * the static PWA gate in CI runs StaticAppApiTest instead.
 */
class GatewayApiTest {
    private static String base;

    @BeforeAll
    static void requireGateway() {
        base = System.getProperty("api.base", System.getenv().getOrDefault("THEDOREY_API_BASE", "http://127.0.0.1:8780"));
        RestAssured.baseURI = base;
        boolean reachable = false;
        try {
            Response res = given().redirects().follow(false).get("/");
            reachable = res.statusCode() == 200 && res.asString().contains("<html");
        } catch (Exception ignored) {
            reachable = false;
        }
        Assumptions.assumeTrue(reachable, "no app is answering at " + base + " (start the app or set -Dapi.base)");
    }

    @Test
    void servesTheAppShell() {
        given()
            .when().get("/")
            .then()
            .statusCode(200)
            .contentType(containsString("text/html"))
            .body(containsString("<!doctype html>"));
    }

    @Test
    void servesTheIpcShimAsNoStoreJavaScript() {
        given()
            .when().get("/__lan/shim.js")
            .then()
            .statusCode(200)
            .contentType(containsString("javascript"))
            .header("Cache-Control", equalTo("no-store"))
            .body(containsString("__TAURI_INTERNALS__"));
    }

    @Test
    void ipcPostExecutesAndReturnsJson() {
        Response res = given()
            .contentType(ContentType.JSON)
            .body("{}")
            .when().post("/__lan/ipc/lan_candidates");

        assertEquals(200, res.statusCode());
        assertTrue(res.contentType().contains("application/json"));
        List<Map<String, Object>> body = res.jsonPath().getList("$");
        assertNotNull(body);
        for (Map<String, Object> candidate : body) {
            assertTrue(candidate.get("url") instanceof String, "candidate url is a string");
            assertTrue(candidate.get("source") instanceof String, "candidate source is a string");
        }
    }

    @Test
    void ipcCommandsArePostOnly() {
        given()
            .when().get("/__lan/ipc/lan_candidates")
            .then()
            .statusCode(405)
            .body(containsString("POST-only"));
    }

    @Test
    void hostOnlyCommandsAreRefusedOverLan() {
        for (String cmd : new String[]{"open_app_window", "open_external_url", "plugin%3Aprocess%7Crestart"}) {
            given()
                .urlEncodingEnabled(false)
                .contentType(ContentType.JSON)
                .body("{\"url\":\"https://example.com/\"}")
                .when().post("/__lan/ipc/" + cmd)
                .then()
                .statusCode(403);
        }
    }

    @Test
    void irreversibleLibraryActionStaysOnTheDesktop() {
        given()
            .contentType(ContentType.JSON)
            .body("{\"action\":\"delete_failed\",\"dryRun\":true}")
            .when().post("/__lan/ipc/library_organize")
            .then()
            .statusCode(403)
            .body(containsString("desktop action"));
    }

    @Test
    void unknownCommandsAndMalformedBodiesFailCleanly() {
        given()
            .contentType(ContentType.JSON)
            .body("{}")
            .when().post("/__lan/ipc/definitely_not_a_command")
            .then()
            .body(containsString("not found"));

        given()
            .contentType(ContentType.JSON)
            .body("{not json")
            .when().post("/__lan/ipc/lan_candidates")
            .then()
            .statusCode(400)
            .body(containsString("invalid JSON"));
    }

    @Test
    void refusesCrossOriginRequests() {
        given()
            .header("Origin", "http://evil.example")
            .when().get("/")
            .then()
            .statusCode(403)
            .body(containsString("cross-origin"));
    }

    @Test
    void assetScopeRefusesRelativeAndTraversalPaths() {
        given()
            .when().get("/__lan/asset/notabsolute")
            .then()
            .statusCode(403)
            .body(containsString("asset scope"));

        given()
            .urlEncodingEnabled(false)
            .when().get("/__lan/asset/" + java.net.URLEncoder.encode("../secret.txt", java.nio.charset.StandardCharsets.UTF_8))
            .then()
            .statusCode(403)
            .body(containsString("asset scope"));
    }

    @Test
    void proxyRefusesMissingOrInvalidTarget() {
        given()
            .when().get("/__lan/proxy")
            .then()
            .statusCode(400)
            .body(containsString("missing or invalid"));
    }

    @Test
    void writeMethodsOnTheAppShellAreRefused() {
        given()
            .when().post("/")
            .then()
            .statusCode(405);
    }
}
