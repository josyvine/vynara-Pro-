package com.vineyard.vynaraPro.app

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/**
 * MCP StreamableHTTP JSON-RPC handler (spec up to 2025-11-25, no legacy SSE).
 * Maps the 4 Vynara Pro procedural tools directly to BuildStepQueue.
 */
class McpHandler(private val stepQueue: BuildStepQueue) {

    private val json = Json { ignoreUnknownKeys = true }

    /**
     * Processes a single JSON-RPC 2.0 POST /mcp request body.
     * Returns null for notifications (HTTP 202 Accepted) or a JSON-RPC response string.
     */
    suspend fun handleRequest(rawBody: String): String? {
        val reqObj = try {
            json.decodeFromString<JsonObject>(rawBody)
        } catch (e: Exception) {
            return errorResponse(JsonNull, -32700, "Parse error: ${e.message}")
        }

        val id: JsonElement = reqObj["id"] ?: JsonNull
        val method = reqObj["method"]?.jsonPrimitive?.content ?: ""
        val params = reqObj["params"]?.let { it as? JsonObject }

        // Notifications omit "id" and expect HTTP 202 with no JSON body.
        if (method.startsWith("notifications/") || !reqObj.containsKey("id")) {
            return null
        }

        return when (method) {
            "initialize" -> successResponse(id, buildJsonObject {
                put("protocolVersion", PROTOCOL_VERSION)
                put("capabilities", buildJsonObject {
                    put("tools", buildJsonObject {
                        put("listChanged", false)
                    })
                })
                put("serverInfo", buildJsonObject {
                    put("name", "vynara-pro-mcp")
                    put("version", "1.0.0")
                })
            })

            "ping" -> successResponse(id, buildJsonObject {})

            "tools/list" -> successResponse(id, buildJsonObject {
                put("tools", toolDefinitionsJson())
            })

            "tools/call" -> handleToolCall(id, params)

            else -> errorResponse(id, -32601, "Method not found: $method")
        }
    }

    private suspend fun handleToolCall(id: JsonElement, params: JsonObject?): String {
        val name = params?.get("name")?.jsonPrimitive?.content?.trim().orEmpty()
        val args = params?.get("arguments")?.let { elem ->
            if (elem is JsonObject) elem else null
        }

        if (name.isBlank()) {
            return errorResponse(id, -32602, "Missing tool name in tools/call params.")
        }

        return try {
            val payload = when (name) {
                TOOL_GET_CONTRACT -> {
                    val c = stepQueue.getContract()
                    buildJsonObject {
                        put("ok", true)
                        put("contract", c.systemInstruction)
                        put("stateSummary", c.stateSummary)
                        put("bounds", c.bounds)
                        put("stepCount", c.stepCount)
                        put("webviewReady", c.webviewReady)
                    }
                }

                TOOL_CLEAR_SCENE -> {
                    val s = stepQueue.clearScene()
                    buildJsonObject {
                        put("ok", s.ok)
                        put("message", s.message)
                        put("stepCount", s.stepCount)
                        put("executedLive", s.executedLive)
                    }
                }

                TOOL_RUN_STEP -> {
                    val title = args?.get("title")?.jsonPrimitive?.content.orEmpty()
                    val code = args?.get("code")?.jsonPrimitive?.content.orEmpty()
                    if (title.isBlank() || code.isBlank()) {
                        return errorResponse(
                            id,
                            -32602,
                            "run_build_step requires non-blank 'title' and 'code' string arguments."
                        )
                    }
                    val out = stepQueue.runBuildStep(title, code)
                    buildJsonObject {
                        put("ok", out.ok)
                        put("queued", out.queued)
                        put("executedLive", out.executedLive)
                        put("meshesAdded", out.meshesAdded)
                        put("bounds", out.bounds)
                        put("stateSummary", out.stateSummary)
                        put("error", out.error)
                        put("message", out.message)
                    }
                }

                TOOL_FINISH_BUILD -> {
                    val s = stepQueue.finishBuild()
                    buildJsonObject {
                        put("ok", s.ok)
                        put("message", s.message)
                        put("stepCount", s.stepCount)
                        put("meshesTotal", s.meshesTotal)
                        put("executedLive", s.executedLive)
                    }
                }

                else -> return errorResponse(id, -32602, "Unknown tool: $name")
            }

            val isToolError = payload["ok"] == JsonPrimitive(false)
            successResponse(id, buildJsonObject {
                put("content", buildJsonArray {
                    add(buildJsonObject {
                        put("type", "text")
                        put("text", payload.toString())
                    })
                })
                put("structuredContent", payload)
                put("isError", isToolError)
            })
        } catch (e: Exception) {
            errorResponse(id, -32000, "Tool execution error in '$name': ${e.message ?: "unexpected error"}")
        }
    }

    private fun toolDefinitionsJson() = buildJsonArray {
        add(buildJsonObject {
            put("name", TOOL_GET_CONTRACT)
            put("description", "Returns the Vynara Pro Three.js r170 procedural step contract, active scene bounds, step count, and state inventory.")
            put("inputSchema", buildJsonObject {
                put("type", "object")
                put("properties", buildJsonObject {})
            })
            put("annotations", buildJsonObject {
                put("readOnlyHint", true)
                put("destructiveHint", false)
            })
        })
        add(buildJsonObject {
            put("name", TOOL_CLEAR_SCENE)
            put("description", "Clears the active 3D scene and persistent step queue to begin building a fresh model.")
            put("inputSchema", buildJsonObject {
                put("type", "object")
                put("properties", buildJsonObject {})
            })
            put("annotations", buildJsonObject {
                put("readOnlyHint", false)
                put("destructiveHint", true)
            })
        })
        add(buildJsonObject {
            put("name", TOOL_RUN_STEP)
            put("description", "Executes or queues one isolated procedural Three.js r170 step using globals THREE, root, state, and helpers.")
            put("inputSchema", buildJsonObject {
                put("type", "object")
                put("properties", buildJsonObject {
                    put("title", buildJsonObject {
                        put("type", "string")
                        put("description", "Short descriptive name for this 3D part.")
                    })
                    put("code", buildJsonObject {
                        put("type", "string")
                        put("description", "Valid async JavaScript body using THREE, root, state, and helpers.")
                    })
                })
                put("required", buildJsonArray {
                    add(JsonPrimitive("title"))
                    add(JsonPrimitive("code"))
                })
            })
            put("annotations", buildJsonObject {
                put("readOnlyHint", false)
                put("destructiveHint", false)
            })
        })
        add(buildJsonObject {
            put("name", TOOL_FINISH_BUILD)
            put("description", "Marks the current procedural build complete, frames the camera if open, and returns scene statistics.")
            put("inputSchema", buildJsonObject {
                put("type", "object")
                put("properties", buildJsonObject {})
            })
            put("annotations", buildJsonObject {
                put("readOnlyHint", true)
                put("destructiveHint", false)
            })
        })
    }

    private fun successResponse(id: JsonElement, result: JsonObject): String {
        return buildJsonObject {
            put("jsonrpc", "2.0")
            put("id", id)
            put("result", result)
        }.toString()
    }

    private fun errorResponse(id: JsonElement, code: Int, message: String): String {
        return buildJsonObject {
            put("jsonrpc", "2.0")
            put("id", id)
            put("error", buildJsonObject {
                put("code", code)
                put("message", message)
            })
        }.toString()
    }

    companion object {
        const val PROTOCOL_VERSION = "2025-11-25"
        const val TOOL_GET_CONTRACT = "get_vynara_contract"
        const val TOOL_CLEAR_SCENE = "clear_scene"
        const val TOOL_RUN_STEP = "run_build_step"
        const val TOOL_FINISH_BUILD = "finish_build"
    }
}
