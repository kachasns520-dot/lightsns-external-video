wit_bindgen::generate!({ path: "wit", world: "runtime" });

use serde_json::Value;
use lightsns_extvideo_core::{handle as core_handle, Ctx};

struct Module;

fn host_call(operation: &str, input: &Value) -> Result<Value, String> {
    let raw = lightsns::module::host::call(operation, &input.to_string())?;
    let envelope: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    if envelope["ok"].as_bool() == Some(true) {
        Ok(envelope.get("data").cloned().unwrap_or(Value::Null))
    } else {
        Err(format!(
            "{}: {}",
            envelope["code"].as_str().unwrap_or("INTERNAL"),
            envelope["message"].as_str().unwrap_or("")
        ))
    }
}

impl exports::lightsns::module::guest::Guest for Module {
    fn handle(event: String, input: String) -> Result<String, String> {
        let input: Value = serde_json::from_str(&input).map_err(|e| e.to_string())?;
        let ctx = Ctx { platform: "mobile", module_id: "lightsns-mb-gadget-external-video" };
        core_handle(&event, &input, &ctx, &host_call).map(|v| v.to_string())
    }
}

export!(Module);
