using System;
using Newtonsoft.Json.Linq;
using UnityEngine;

namespace StudioRaming.WarudoAgentBridge
{
    // Scene N press for the Studio Raming scene-link products (Outfit Switcher, Skybox Switcher and any later follower).
    // Those products read the number key with UnityEngine.Input, which no in-process hook of this bridge reaches, but a key press ends in
    // four shader-global floats (SrSceneLink.cs: _SrScene, _SrSceneSender, _SrSceneCount, _SrSceneFrame) that every follower polls once per frame.
    // This writes the same four values in the same order, so a follower runs its own Scene N code (SceneMap lookup, outfit or sky switch).
    // It does not run the sender side (the key read and the sender's own entry), and a follower with Scene N link off ignores it.
    public sealed partial class AgentBridgePlugin
    {
        const int SceneLinkMax = 99;
        const float SceneLinkCountWrap = 1000000f;
        static readonly int SceneId = Shader.PropertyToID("_SrScene"), SceneSenderId = Shader.PropertyToID("_SrSceneSender"),
            SceneCountId = Shader.PropertyToID("_SrSceneCount"), SceneFrameId = Shader.PropertyToID("_SrSceneFrame");

        static object SceneLinkState()
        {
            return new
            {
                scene = Shader.GetGlobalFloat(SceneId), sender = Shader.GetGlobalFloat(SceneSenderId),
                count = Shader.GetGlobalFloat(SceneCountId), frame = Shader.GetGlobalFloat(SceneFrameId)
            };
        }

        object ScenePress(JObject p)
        {
            int scene = (int?)p["scene"] ?? throw new ArgumentException("scene is required.");
            if (scene < 1 || scene > SceneLinkMax) throw new ArgumentException("scene must be 1.." + SceneLinkMax + ".");
            // 0 = no product. A follower ignores a press that carries its own product id (SrSceneIds 1..10), so the default never collides.
            int sender = (int?)p["sender"] ?? 0;
            if (sender < 0 || sender > SceneLinkMax) throw new ArgumentException("sender must be 0.." + SceneLinkMax + ".");
            object before = SceneLinkState();
            float now = Time.unscaledTime;   // the clock the followers compare the frame against
            float count = Shader.GetGlobalFloat(SceneCountId);
            count = (count >= SceneLinkCountWrap - 1f || count < 0f) ? 1f : count + 1f;
            Shader.SetGlobalFloat(SceneId, scene);
            Shader.SetGlobalFloat(SceneSenderId, sender);
            Shader.SetGlobalFloat(SceneFrameId, now);
            Shader.SetGlobalFloat(SceneCountId, count);   // last: a reader that sees the new count sees the new scene
            return new
            {
                pressed = scene, sender, before, after = SceneLinkState(), persisted = false,
                note = "A follower reacts on its next frame, only with its Scene N link on, and only when it has been polling since before this press (the first poll after the option is switched on sets its baseline). Read the follower's own state to see the result."
            };
        }
    }
}
