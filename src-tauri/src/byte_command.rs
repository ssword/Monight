//! A byte command receives a PDF from the webview as its raw request body, so the bytes
//! never pass through JSON. Its other arguments arrive as percent-encoded JSON in the
//! `Monight-Args` header, because header values must be ASCII and Document paths need not be.
//! When Tauri falls back from its custom protocol to `postMessage`, the body arrives as a
//! JSON number array instead, which is slow but still correct.

use std::borrow::Cow;

use serde::{de::DeserializeOwned, Deserialize};
use tauri::http::HeaderMap;
use tauri::ipc::{InvokeBody, Request};

const ARGS_HEADER: &str = "monight-args";

pub(crate) fn parse<'a, T: DeserializeOwned>(
    request: &'a Request<'_>,
) -> Result<(T, Cow<'a, [u8]>), String> {
    parse_parts(request.body(), request.headers())
}

fn parse_parts<'a, T: DeserializeOwned>(
    body: &'a InvokeBody,
    headers: &HeaderMap,
) -> Result<(T, Cow<'a, [u8]>), String> {
    let bytes = match body {
        InvokeBody::Raw(bytes) => Cow::Borrowed(bytes.as_slice()),
        InvokeBody::Json(value) => Cow::Owned(
            Vec::<u8>::deserialize(value)
                .map_err(|_| "Expected PDF bytes as the request body".to_string())?,
        ),
    };
    let encoded = headers
        .get(ARGS_HEADER)
        .ok_or("Missing command arguments")?
        .to_str()
        .map_err(|error| format!("Invalid command arguments: {error}"))?;
    let json = percent_encoding::percent_decode_str(encoded)
        .decode_utf8()
        .map_err(|error| format!("Invalid command arguments: {error}"))?;
    let args = serde_json::from_str(&json)
        .map_err(|error| format!("Invalid command arguments: {error}"))?;
    Ok((args, bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize, Debug, PartialEq)]
    struct Args {
        path: String,
    }

    fn headers(value: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert("Monight-Args", value.parse().unwrap());
        headers
    }

    #[test]
    fn returns_the_raw_body_and_decodes_non_ascii_arguments() {
        // encodeURIComponent('{"path":"/文档/规则.pdf"}')
        let encoded = "%7B%22path%22%3A%22%2F%E6%96%87%E6%A1%A3%2F%E8%A7%84%E5%88%99.pdf%22%7D";
        let body = InvokeBody::Raw(b"%PDF-1.7".to_vec());

        let (args, bytes) = parse_parts::<Args>(&body, &headers(encoded)).unwrap();

        assert_eq!(
            args,
            Args {
                path: "/文档/规则.pdf".into()
            }
        );
        assert_eq!(&*bytes, b"%PDF-1.7");
    }

    #[test]
    fn accepts_the_number_array_that_the_post_message_fallback_sends() {
        let body = InvokeBody::Json(serde_json::json!([37, 80, 68, 70]));

        let (_, bytes) = parse_parts::<serde_json::Value>(&body, &headers("%7B%7D")).unwrap();

        assert_eq!(&*bytes, b"%PDF");
    }

    #[test]
    fn rejects_a_json_body_that_is_not_bytes() {
        let body = InvokeBody::Json(serde_json::json!({ "bytes": [37, 80] }));

        let error = parse_parts::<serde_json::Value>(&body, &headers("%7B%7D")).unwrap_err();

        assert_eq!(error, "Expected PDF bytes as the request body");
    }

    #[test]
    fn rejects_a_request_without_arguments() {
        let body = InvokeBody::Raw(vec![1]);

        let error = parse_parts::<serde_json::Value>(&body, &HeaderMap::new()).unwrap_err();

        assert_eq!(error, "Missing command arguments");
    }
}
