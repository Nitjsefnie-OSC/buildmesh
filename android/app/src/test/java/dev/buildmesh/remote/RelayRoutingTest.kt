package dev.buildmesh.remote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class RelayRoutingTest {
    private val api = RoutingMesh(1, "api")
    private val gateway = RoutingMesh(2, "api-gateway")
    private val web = RoutingMesh(3, "Web App")
    private val world = RoutingWorld(
        meshes = listOf(api, gateway, web),
        nodes = listOf(
            RoutingNode(10, 1, "fix-login"),
            RoutingNode(11, 1, "fix-login-flaky"),
            RoutingNode(20, 2, "rate-limit"),
            RoutingNode(30, 3, "nav bar"),
        ),
    )

    private fun error(text: String) = (routeComposer(text, world) as ComposerRoute.Error).message
    private fun nodes(text: String) = routeComposer(text, world) as ComposerRoute.Nodes

    @Test fun plainTextAsksCompanionAcrossEveryMesh() {
        val route = routeComposer("  What needs me today?  ", world) as ComposerRoute.Companion
        assertEquals("What needs me today?", route.body)
        assertEquals(emptyList<RelayTarget>(), route.targets)
    }

    @Test fun aMeshAloneScopesCompanionToIt() {
        val route = routeComposer("@api what is left on the login work?", world) as ComposerRoute.Companion
        assertEquals(ComposerRoute.Companion("what is left on the login work?", api), route)
        assertEquals(listOf(RelayTarget(1, null)), route.targets)
        assertEquals(ComposerRoute.Companion("status?", web), routeComposer("@WEB APP status?", world))
    }

    @Test fun aNodeIsMessagedDirectlyWithoutTheMention() {
        assertEquals(
            ComposerRoute.Nodes("rebase on main, then re-run the tests", listOf("api / fix-login"), listOf(RelayTarget(1, 10))),
            nodes("@api/fix-login rebase on main, then re-run the tests"),
        )
        assertEquals("ship it", nodes("@web app/nav bar ship it").body)
        assertEquals("go", nodes("@api/fix-login, go").body)
    }

    @Test fun theLongestNameWinsAndANodeIsAddressedOnce() {
        val route = nodes("@api-gateway/rate-limit and @api/fix-login-flaky stop for now")
        assertEquals(listOf("api-gateway / rate-limit", "api / fix-login-flaky"), route.labels)
        assertEquals(listOf(RelayTarget(2, 20), RelayTarget(1, 11)), route.targets)
        assertEquals("and stop for now", route.body)
        assertEquals(listOf(RelayTarget(1, 10)), nodes("@api/fix-login @api/fix-login go").targets)
    }

    @Test fun anEscapedAtIsText() {
        assertEquals(ComposerRoute.Companion("Use @types/node 22 in every Mesh", null), routeComposer("Use \\@types/node 22 in every Mesh", world))
        assertTrue(routeComposer("email me at adam@example.com", world) is ComposerRoute.Companion)
    }

    @Test fun ambiguousOrUnknownTargetsAreRefused() {
        assertEquals("No Mesh or node matches @nowhere. Pick one from the list, or write \\@ to send a plain @.", error("@nowhere do the thing"))
        assertTrue("@api/missing-node" in error("@api/missing-node go"))
        assertTrue("not both" in error("@api @api/fix-login go"))
        assertTrue("one Mesh at a time" in error("@api @api-gateway compare"))
        assertEquals("Write a message after the mention.", error("@api/fix-login"))
        assertEquals(ComposerRoute.Empty, routeComposer("   \n ", world))
    }

    @Test fun aDirectMessageStopsAtTheDesktopsLimit() {
        val many = RoutingWorld(listOf(api), (0..MAX_DIRECT_TARGETS).map { RoutingNode(it + 1L, 1, "n" + it.toString().padStart(2, '0')) })
        fun text(count: Int) = many.nodes.take(count).joinToString(" ") { "@api/${it.name}" } + " stop"
        assertTrue(routeComposer(text(MAX_DIRECT_TARGETS + 1), many) is ComposerRoute.Error)
        assertTrue(routeComposer(text(MAX_DIRECT_TARGETS), many) is ComposerRoute.Nodes)
    }

    @Test fun commandsNeverReachCompanion() {
        fun command(text: String) = (routeComposer(text, world) as ComposerRoute.Command).command
        assertEquals(RelayCommand.Open(1, null), command("/open @api"))
        assertEquals(RelayCommand.Open(1, 10), command("/open @api/fix-login"))
        assertEquals(RelayCommand.Channel(2), command("/channel @api-gateway"))
        assertEquals(RelayCommand.Spawn(1, null), command("/spawn @api"))
        assertEquals(RelayCommand.Spawn(1, "fix the flaky login test"), command("/spawn @api fix the flaky login test"))
        assertEquals(RelayCommand.Workspace, command("/workspace"))
        assertEquals(RelayCommand.Help, command("/HELP"))
    }

    @Test fun aWrongCommandSaysWhatItNeeds() {
        assertTrue("/help" in error("/deploy @api"))
        assertEquals("/open needs exactly one target, for example /open @api.", error("/open"))
        error("/open @api @api-gateway")
        assertEquals("/channel takes a Mesh, for example /channel @api.", error("/channel @api/fix-login"))
        error("/spawn @nowhere")
    }

    @Test fun mentionsSuggestMeshesFirstThenNodes() {
        fun labels(query: String) = mentionOptions(query, world).map { it.label }
        assertEquals(listOf("api", "api-gateway", "Web App"), labels(""))
        assertEquals(listOf("api", "api-gateway"), labels("api"))
        assertEquals(listOf("api / fix-login", "api / fix-login-flaky"), labels("fix"))
        assertEquals(listOf("api-gateway"), labels("gate"))
        assertEquals(listOf("api-gateway / rate-limit"), labels("api-g/"))
        assertEquals(listOf("@api/fix-login", "@api/fix-login-flaky"), mentionOptions("api/fix", world).map { it.insert })
        assertEquals(8, mentionOptions("mesh", RoutingWorld((1L..50L).map { RoutingMesh(it, "mesh-$it") }, emptyList())).size)
    }

    @Test fun aDraftedAnswerNeverAddressesSomeoneElse() {
        assertEquals("Use \\@types/node and ping \\@alice", escapeDraft("Use @types/node and ping @alice"))
        val card = RollupCard("node/10", 1, "api", 10, "fix-login", null, "question", "Which?", listOf("Use @types/node"), 0)
        assertEquals(ComposerRoute.Nodes("Use @types/node", listOf("api / fix-login"), listOf(RelayTarget(1, 10))), nodes(answerDraft(card, card.choices[0])))
        assertEquals("@api Diagnose why api / fix-login has stalled and say what you would do next.", diagnosisDraft(card))
        assertEquals("@api Diagnose why Review has stalled and say what you would do next.", diagnosisDraft(card.copy(nodeId = null, nodeName = "Review")))
    }

    @Test fun aPlainTerminalOrArchivedNodeCannotBeAddressed() {
        val meshes = listOf("""{"id":1,"name":"api"}""")
        val listed = listOf(
            """{"id":10,"mesh_id":1,"name":"agent","status":"idle","provider":"claude"}""",
            """{"id":11,"mesh_id":1,"name":"shell","status":"idle","provider":"terminal"}""",
            """{"id":12,"mesh_id":1,"name":"old","status":"archived","provider":"claude"}""",
        )
        fun read(rows: List<String>) = rows.map { kotlinx.serialization.json.Json.parseToJsonElement(it).obj() }
        assertEquals(RoutingWorld(listOf(api), listOf(RoutingNode(10, 1, "agent"))), routingWorld(read(meshes), read(listed)))
    }
}
