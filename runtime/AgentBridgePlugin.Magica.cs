using System;
using System.Collections;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using Newtonsoft.Json.Linq;
using UnityEngine;

namespace StudioRaming.WarudoAgentBridge
{
    public sealed partial class AgentBridgePlugin
    {
        // object.magica is read-only. Playground does not reference the MagicaClothV2 assembly, so every
        // member is found by name through reflection and only the fixed list below is ever touched: no
        // setters, no Initialize/ResetCloth, no NativeArray or proxy memory. A missing member is reported
        // in notes and never thrown.
        const int MaxMagicaCloths = 16;
        const int MaxMagicaRootBones = 32;
        const BindingFlags MagicaFlags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static;

        static Type magicaClothType;
        static Type magicaManagerType;
        // Reflection results per "Type|member|argCount"; a null value caches "this member does not exist".
        static readonly Dictionary<string, MemberInfo> magicaMembers = new Dictionary<string, MemberInfo>();

        static bool FindMagicaTypes()
        {
            if (magicaClothType != null) return true;
            foreach (Assembly assembly in AppDomain.CurrentDomain.GetAssemblies())
            {
                Type cloth;
                try { cloth = assembly.GetType("MagicaCloth2.MagicaCloth", false); }
                catch (Exception) { continue; }
                if (cloth == null) continue;
                magicaClothType = cloth;
                magicaManagerType = assembly.GetType("MagicaCloth2.MagicaManager", false);
                return true;
            }
            return false;
        }

        // Properties and fields may be non-public but are only read (getter, never a setter); methods must be public
        // and match the exact parameter types, so an overload that mutates state can never be picked by name.
        static MemberInfo MagicaMember(Type type, string name, Type[] argTypes)
        {
            string key = type.FullName + "|" + name + "|" + string.Join(",", argTypes.Select(t => t.FullName).ToArray());
            MemberInfo found;
            if (magicaMembers.TryGetValue(key, out found)) return found;
            if (argTypes.Length == 0)
            {
                var property = type.GetProperty(name, MagicaFlags, null, null, System.Type.EmptyTypes, null);
                if (property != null && property.GetGetMethod(true) != null) found = property;
                found = found ?? type.GetField(name, MagicaFlags);
            }
            found = found ?? type.GetMethod(name, BindingFlags.Public | BindingFlags.Instance | BindingFlags.Static, null, argTypes, null);
            magicaMembers[key] = found;
            return found;
        }

        // Reads one property, field or parameterless/one-argument method. Returns false and adds a note when the member is missing or throws.
        static bool MagicaTry(object target, Type staticType, string name, JArray notes, out object value, params object[] args)
        {
            value = null;
            Type type = target != null ? target.GetType() : staticType;
            if (type == null) { notes.Add(name + ": owner is missing."); return false; }
            MemberInfo member = MagicaMember(type, name, args.Select(x => x.GetType()).ToArray());
            if (member == null) { notes.Add(type.Name + "." + name + " not found in this MagicaCloth2 version."); return false; }
            try
            {
                if (member is PropertyInfo) value = ((PropertyInfo)member).GetValue(target, null);
                else if (member is FieldInfo) value = ((FieldInfo)member).GetValue(target);
                else value = ((MethodInfo)member).Invoke(target, args);
                return true;
            }
            catch (Exception e)
            {
                notes.Add(type.Name + "." + name + " failed: " + e.GetBaseException().Message);
                return false;
            }
        }

        // Dotted path such as "cullingSettings.cameraCullingMode"; each segment may be a property, field or getter method.
        static bool MagicaPath(object root, string path, JArray notes, out object value)
        {
            value = root;
            foreach (string segment in path.Split('.'))
            {
                if (value == null) { notes.Add(path + ": null before '" + segment + "'."); return false; }
                if (!MagicaTry(value, null, segment, notes, out value)) return false;
            }
            return true;
        }

        JToken MagicaRead(object root, string path, JArray notes)
        {
            object value;
            return MagicaPath(root, path, notes, out value) ? MagicaValue(value) : JValue.CreateNull();
        }

        JToken MagicaValue(object value)
        {
            if (value == null) return JValue.CreateNull();
            if (value is bool || value is string || value.GetType().IsEnum || value.GetType().IsPrimitive ||
                value is Vector2 || value is Vector3 || value is Vector4 || value is Quaternion) return FieldValue(value);
            // Bit-field structs (BitField32 and similar) expose their raw bits as Value.
            Type type = value.GetType();
            if (type.IsValueType)
            {
                MemberInfo bits = MagicaMember(type, "Value", System.Type.EmptyTypes);
                try
                {
                    if (bits is PropertyInfo) return FieldValue(((PropertyInfo)bits).GetValue(value, null));
                    if (bits is FieldInfo) return FieldValue(((FieldInfo)bits).GetValue(value));
                }
                catch (Exception) { }
            }
            return new JValue(value.ToString());
        }

        JObject MagicaTransformInfo(Transform bone, Transform inspectedRoot)
        {
            if (bone == null) return new JObject { ["missing"] = true };
            return new JObject
            {
                ["instanceId"] = bone.GetInstanceID(),
                ["path"] = ObjectPath(bone),
                ["insideInspectedRoot"] = bone == inspectedRoot || bone.IsChildOf(inspectedRoot),
                ["activeInHierarchy"] = bone.gameObject.activeInHierarchy,
            };
        }

        object MagicaOperation(GameObject go)
        {
            if (!FindMagicaTypes()) throw new InvalidOperationException("MAGICA_NOT_LOADED: no MagicaCloth2.MagicaCloth type is loaded in this WARUDO session.");
            Component[] all = go.GetComponentsInChildren(magicaClothType, true);
            var cloths = new JArray();
            foreach (Component cloth in all.Where(c => c != null).Take(MaxMagicaCloths)) cloths.Add(MagicaCloth(cloth, go.transform));
            var result = new JObject
            {
                ["objectId"] = go.GetInstanceID(),
                ["path"] = ObjectPath(go.transform),
                ["clothCount"] = all.Length,
                ["cloths"] = cloths,
            };
            if (all.Length > MaxMagicaCloths) result["truncated"] = true;
            return result;
        }

        JObject MagicaCloth(Component cloth, Transform inspectedRoot)
        {
            var notes = new JArray();
            var behaviour = cloth as Behaviour;
            var result = new JObject
            {
                ["path"] = ObjectPath(cloth.transform),
                ["componentId"] = cloth.GetInstanceID(),
                ["enabled"] = behaviour == null ? JValue.CreateNull() : new JValue(behaviour.enabled),
                ["isActiveAndEnabled"] = behaviour == null ? JValue.CreateNull() : new JValue(behaviour.isActiveAndEnabled),
                ["activeInHierarchy"] = cloth.gameObject.activeInHierarchy,
            };

            object data;
            MagicaTry(cloth, null, "SerializeData", notes, out data);
            var serialize = new JObject();
            foreach (string path in new[] { "clothType", "updateMode", "cullingSettings.cameraCullingMode", "cullingSettings.cameraCullingMethod", "gravity", "blendWeight", "damping.value" })
                serialize[path] = data == null ? JValue.CreateNull() : MagicaRead(data, path, notes);
            result["serializeData"] = serialize;

            var rootBones = new JArray();
            Transform firstBone = null;
            object rawBones = null;
            if (data != null) MagicaTry(data, null, "rootBones", notes, out rawBones);
            var boneList = rawBones as IEnumerable;
            if (boneList != null)
            {
                int count = 0;
                foreach (object entry in boneList)
                {
                    if (count == 0) firstBone = entry as Transform;
                    if (count < MaxMagicaRootBones) rootBones.Add(MagicaTransformInfo(entry as Transform, inspectedRoot));
                    count++;
                }
                result["rootBoneCount"] = count;
                if (count > MaxMagicaRootBones) result["rootBonesTruncated"] = true;
            }
            result["rootBones"] = rootBones;

            object data2;
            result["initVersion"] = MagicaTry(cloth, null, "GetSerializeData2", notes, out data2) ? MagicaRead(data2, "initData.initVersion", notes) : JValue.CreateNull();

            Animator animator = cloth.GetComponentInParent<Animator>();
            result["parentAnimator"] = animator == null
                ? new JObject { ["exists"] = false }
                : new JObject
                {
                    ["exists"] = true,
                    ["path"] = ObjectPath(animator.transform),
                    ["cullingMode"] = animator.cullingMode.ToString(),
                    ["updateMode"] = animator.updateMode.ToString(),
                };

            object process;
            MagicaTry(cloth, null, "Process", notes, out process);
            var processInfo = new JObject();
            foreach (string path in new[] { "TeamId", "Result.GetResultString", "IsValid", "IsRunning", "IsEnable", "IsCameraCullingInvisible", "IsDistanceCullingInvisible", "IsSkipWriting", "GetStateFlag" })
                processInfo[path] = process == null ? JValue.CreateNull() : MagicaRead(process, path, notes);
            result["process"] = processInfo;

            object teamIdValue = null;
            if (process != null) MagicaTry(process, null, "TeamId", new JArray(), out teamIdValue);
            var team = new JObject();
            object teamManager = null;
            MagicaTry(null, magicaManagerType, "Team", notes, out teamManager);
            object contains;
            team["containsTeamData"] = teamManager != null && teamIdValue is int && MagicaTry(teamManager, null, "ContainsTeamData", notes, out contains, teamIdValue)
                ? MagicaValue(contains) : JValue.CreateNull();
            team["clothTimeScale"] = MagicaRead(cloth, "GetTimeScale", notes);
            object scale, playing;
            team["globalTimeScale"] = MagicaTry(null, magicaManagerType, "GetGlobalTimeScale", notes, out scale) ? MagicaValue(scale) : JValue.CreateNull();
            team["isPlaying"] = MagicaTry(null, magicaManagerType, "IsPlaying", notes, out playing) ? MagicaValue(playing) : JValue.CreateNull();
            result["team"] = team;

            var unity = new JObject { ["timeScale"] = Time.timeScale, ["deltaTime"] = Time.deltaTime, ["frameCount"] = Time.frameCount };
            if (firstBone == null) notes.Add("No readable first root bone, so endBone is null.");
            else
            {
                // Follow the first child down the first chain; the cap guards against a malformed hierarchy.
                Transform end = firstBone;
                for (int depth = 0; end.childCount > 0 && depth < 256; depth++) end = end.GetChild(0);
                unity["endBone"] = new JObject { ["path"] = ObjectPath(end), ["position"] = FieldValue(end.position), ["localRotation"] = FieldValue(end.localRotation) };
            }
            result["unity"] = unity;
            result["notes"] = notes;
            return result;
        }
    }
}
