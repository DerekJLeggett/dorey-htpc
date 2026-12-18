package com.thedorey.api;

import io.restassured.RestAssured;
import io.restassured.http.ContentType;
import io.restassured.response.Response;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;

import static io.restassured.RestAssured.given;
import static org.hamcrest.Matchers.containsString;
import static org.hamcrest.Matchers.equalTo;
import static org.junit.jupiter.api.Assertions.*;

/**
 * Contract and security tests for the built PWA served statically.
 *
 * Target comes from -Dstatic.base or THEDOREY_STATIC_BASE (for example
 * http://127.0.0.1:4200 with `node e2e/serve-dist.mjs`). CI builds the app,
 * starts that server, and runs this class. Skipped when no static target is
 * configured.
 */
class StaticAppApiTest {
    private static String base;

    @BeforeAll
    static void requireStaticServer() {
        base = System.getProperty("static.base", System.getenv("THEDOREY_STATIC_BASE"));
        Assumptions.assumeTrue(base != null && !base.isBlank(),
            "set -Dstatic.base=http://127.0.0.1:4200 (serve the production build with e2e/serve-dist.mjs)");
        RestAssured.baseURI = base;
        boolean reachable = false;
        try {
            reachable = given().get("/").statusCode() == 200;
        } catch (Exception ignored) {
            reachable = false;
        }
        Assumptions.assumeTrue(reachable, "no static server is answering at " + base);
    }

    @Test
    void servesTheBuiltAppAndDeepLinks() {
        for (String path : new String[]{"/", "/radio", "/iptv/recordings"}) {
            given()
                .when().get(path)
                .then()
                .statusCode(200)
                .contentType(containsString("text/html"))
                .body(containsString("<app-root"));
        }
    }

    @Test
    void responsesCarrySecurityHeaders() {
        given()
            .when().get("/")
            .then()
            .statusCode(200)
            .header("X-Content-Type-Options", equalTo("nosniff"))
            .header("X-Frame-Options", equalTo("DENY"))
            .header("Referrer-Policy", equalTo("no-referrer"));
    }

    @Test
    void missingAssetsAre404AndNotHtml() {
        for (String path : new String[]{"/missing-chunk.js", "/assets/nope.png", "/main.js.map"}) {
            Response res = given().when().get(path);
            assertEquals(404, res.statusCode(), path);
            assertFalse(res.contentType().contains("text/html"), path + " must not fall back to index.html");
        }
    }

    @Test
    void writeMethodsAreRefusedWithAllow() {
        for (String method : new String[]{"post", "put", "delete", "patch"}) {
            Response res = switch (method) {
                case "post" -> given().contentType(ContentType.JSON).body("{\"x\":1}").when().post("/radio");
                case "put" -> given().contentType(ContentType.JSON).body("{\"x\":1}").when().put("/radio");
                case "delete" -> given().when().delete("/radio");
                default -> given().contentType(ContentType.JSON).body("{\"x\":1}").when().patch("/radio");
            };
            assertEquals(405, res.statusCode(), method);
            assertTrue(res.header("Allow").contains("GET"), method + " Allow header");
        }
    }

    @Test
    void pathTraversalIsRefused() {
        for (String path : new String[]{"/%2e%2e/package.json", "/assets/../../package.json", "/..%2fpackage.json"}) {
            Response res = given().urlEncodingEnabled(false).when().get(path);
            assertTrue(res.statusCode() == 403 || res.statusCode() == 404, path + " status " + res.statusCode());
            assertFalse(res.asString().contains("\"dependencies\""), path + " leaked package.json");
        }
    }

    @Test
    void aHeadRequestCarriesHeadersWithoutABody() {
        Response res = given().when().head("/");
        assertEquals(200, res.statusCode());
        assertTrue(res.header("X-Content-Type-Options").equals("nosniff"));
        assertTrue(res.asString().isEmpty(), "HEAD must not return a body");
    }
}
