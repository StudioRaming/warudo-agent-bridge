using System;
using System.Linq;
using Newtonsoft.Json.Linq;
using Warudo.Core;
using Warudo.Core.Graphs;

namespace StudioRaming.WarudoAgentBridge
{
    // Blueprints (graphs) and their nodes.
    public sealed partial class AgentBridgePlugin
    {
        Graph GraphById(JObject p)
        {
            if (Context.OpenedScene == null) throw new InvalidOperationException("NO_SCENE: no WARUDO scene is open.");
            Guid id;
            if (!Guid.TryParse(Required(p, "graphId"), out id)) throw new ArgumentException("Invalid graphId.");
            return Context.OpenedScene.GetGraph(id) ?? throw new ArgumentException("GRAPH_NOT_FOUND: refresh warudo_blueprint_list.");
        }

        Node NodeById(JObject p)
        {
            Graph graph = GraphById(p);
            Guid id;
            if (!Guid.TryParse(Required(p, "nodeId"), out id)) throw new ArgumentException("Invalid nodeId.");
            return graph.GetNode(id) ?? throw new ArgumentException("NODE_NOT_FOUND: refresh warudo_blueprint_get.");
        }

        static object DescribeGraph(Graph graph)
        {
            return new { id = graph.Id.ToString(), name = graph.Name, enabled = graph.Enabled, order = graph.Order, nodeCount = graph.GetNodes().Count };
        }

        static object DescribeNode(Node node)
        {
            var meta = node.GetTypeMeta();
            return new
            {
                id = node.Id.ToString(),
                graphId = node.Graph == null ? null : node.Graph.Id.ToString(),
                name = node.Name,
                typeId = meta == null ? null : meta.Id,
                title = meta == null || meta.NodeType == null ? null : meta.NodeType.title,
                category = meta == null || meta.NodeType == null ? null : meta.NodeType.category,
                typeName = node.GetType().FullName,
                dataInputs = node.DataInputPortCollection.GetPorts().Keys.ToArray(),
                dataOutputs = node.DataOutputPortCollection.GetPorts().Keys.ToArray(),
                flowInputs = node.FlowInputPortCollection.GetPorts().Keys.ToArray(),
                flowOutputs = node.FlowOutputPortCollection.GetPorts().Keys.ToArray(),
                triggers = node.TriggerPortCollection.GetPorts().Keys.ToArray()
            };
        }

        object NodeTypes(JObject p)
        {
            string query = (string)p["query"] ?? "";
            int limit = Math.Min((int?)p["limit"] ?? 40, 200);
            var found = Context.NodeTypeRegistry.GetRegisteredTypes().Values
                .Where(meta => meta != null && meta.NodeType != null && meta.Type != null)
                .Where(meta => query.Length == 0 || (meta.NodeType.title ?? "").IndexOf(query, StringComparison.OrdinalIgnoreCase) >= 0
                    || (meta.Id ?? "").IndexOf(query, StringComparison.OrdinalIgnoreCase) >= 0
                    || (meta.NodeType.category ?? "").IndexOf(query, StringComparison.OrdinalIgnoreCase) >= 0)
                .OrderBy(meta => meta.NodeType.category).ThenBy(meta => meta.NodeType.title).ToArray();
            return new
            {
                total = found.Length,
                types = found.Take(limit).Select(meta => new { typeId = meta.Id, title = meta.NodeType.title, category = meta.NodeType.category, typeName = meta.Type.FullName }).ToArray()
            };
        }

        // Adds a node the way the editor add-node menu does (Graph.AddNode(typeId)), with no connections; wire it with the existing node tools.
        object NodeAdd(JObject p)
        {
            Graph graph = GraphById(p);
            string typeId = Required(p, "typeId");
            var meta = Context.NodeTypeRegistry.GetTypeMeta(typeId);
            if (meta == null || meta.NodeType == null) throw new ArgumentException("NODE_TYPE_NOT_FOUND: refresh warudo_node_types.");
            string name = (string)p["name"];
            if (name != null && (string.IsNullOrWhiteSpace(name) || name.Length > 256)) throw new ArgumentException("name must be 1..256 characters.");
            int before = graph.GetNodes().Count;
            Node node = graph.AddNode(typeId);
            try
            {
                if (name != null) node.Name = name;
                if (p["x"] != null || p["y"] != null) node.GraphPosition = new UnityEngine.Vector2((float?)p["x"] ?? 0f, (float?)p["y"] ?? 0f);
            }
            catch
            {
                graph.RemoveNode(node.Id);
                throw;
            }
            return new
            {
                node = DescribeNode(node), graphId = graph.Id.ToString(), nodeCountBefore = before, nodeCountAfter = graph.GetNodes().Count, persisted = false,
                restore = new { tool = "warudo_node_remove", input = new { graphId = graph.Id.ToString(), nodeId = node.Id.ToString() } }
            };
        }

        object NodeRemove(Node node)
        {
            Graph graph = node.Graph;
            var removed = DescribeNode(node);
            int before = graph.GetNodes().Count;
            graph.RemoveNode(node.Id);
            return new { removed, graphId = graph.Id.ToString(), nodeCountBefore = before, nodeCountAfter = graph.GetNodes().Count, persisted = false };
        }

        object GraphOperation(string op, JObject p)
        {
            if (op == "graph.list")
            {
                if (Context.OpenedScene == null) throw new InvalidOperationException("NO_SCENE: no WARUDO scene is open.");
                string query = (string)p["query"] ?? "";
                return Context.OpenedScene.GetGraphs().Values
                    .Where(g => query.Length == 0 || (g.Name ?? "").IndexOf(query, StringComparison.OrdinalIgnoreCase) >= 0)
                    .OrderBy(g => g.Order).Select(DescribeGraph).ToArray();
            }
            if (op == "graph.get")
            {
                Graph graph = GraphById(p);
                bool connections = (bool?)p["includeConnections"] ?? true;
                var serialized = connections ? graph.Serialize() : null;
                return new
                {
                    graph = DescribeGraph(graph),
                    nodes = graph.GetNodes().Values.Select(DescribeNode).ToArray(),
                    dataConnections = serialized == null || serialized.dataConnections == null ? null : serialized.dataConnections
                        .Select(c => new { from = c.outputNode.ToString(), fromPort = c.outputPort, to = c.inputNode.ToString(), toPort = c.inputPort }).ToArray(),
                    flowConnections = serialized == null || serialized.flowConnections == null ? null : serialized.flowConnections
                        .Select(c => new { from = c.outputNode.ToString(), fromPort = c.outputPort, to = c.inputNode.ToString(), toPort = c.inputPort }).ToArray()
                };
            }
            if (op == "graph.enabled")
            {
                Graph graph = GraphById(p);
                bool enabled = (bool?)p["enabled"] ?? throw new ArgumentException("enabled is required.");
                bool before = graph.Enabled;
                if (Context.Service != null) Context.Service.SetGraphEnabled(graph.Id, enabled);
                else graph.Enabled = enabled;
                return new { graph = DescribeGraph(graph), before, after = graph.Enabled, persisted = false };
            }
            if (op == "node.types") return NodeTypes(p);
            if (op == "node.add") return NodeAdd(p);
            Node node = NodeById(p);
            if (op == "node.remove") return NodeRemove(node);
            if (op == "node.fields") return EntityFields(node, p, DescribeNode(node));
            if (op == "node.patch") return EntityPatch(node, p["fields"] as JObject, DescribeNode(node));
            if (op == "node.flow")
            {
                string input = (string)p["input"] ?? "Enter";
                if (!node.FlowInputPortCollection.ContainsPort(input))
                    throw new ArgumentException("Node has no flow input '" + input + "'. Flow inputs: " + string.Join(", ", node.FlowInputPortCollection.GetPorts().Keys));
                if (!node.Graph.Enabled) throw new InvalidOperationException("GRAPH_DISABLED: enable the blueprint first (warudo_blueprint_enabled).");
                node.Graph.InvokeFlowAtInput(node, input, false);
                return new { node = DescribeNode(node), input, invoked = true };
            }
            throw new ArgumentException("Unsupported blueprint operation: " + op);
        }
    }
}
