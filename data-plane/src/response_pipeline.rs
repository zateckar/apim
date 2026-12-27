//! Upstream transport, buffered validation and response transforms.
use super::*;
use crate::origin_pool::Origin;

impl Gateway {
    /// One attempt at one origin. The transport error goes to the exchange in the exchange's two words, so the 502
    /// says it could not reach the backend and the access line can say why (`exchange::Transport`).
    pub(super) async fn send_upstream(
        &self,
        origin: &Origin,
        request: Request<Body>,
        observed: &mut Exchange,
    ) -> Result<Response<Incoming>, Failure> {
        let uri = request.uri().clone();
        if request.uri().scheme_str() == Some("https") {
            let mut detail = None;
            let result = origin
                .secure
                .as_ref()
                .ok_or(Failure::Transport)?
                .request(request, &mut detail)
                .await;
            if let Some(transport) = detail {
                observed.transport_failed(transport, &uri);
            }
            return result;
        }
        self.client.request(request).await.map_err(|error| {
            observed.transport_failed(exchange::Transport::of(&error), &uri);
            Failure::Transport
        })
    }

    pub(super) async fn finish(
        &self,
        input: Response<Incoming>,
        rules: &RouteRules,
        operation: Option<&OperationRules>,
        settings: &Settings,
        Reply { head, paced, carry }: Reply,
        issues: &mut Issues,
    ) -> Result<Response<Body>, Failure> {
        let (mut parts, mut original) = input.into_parts();
        strip_hops(&mut parts.headers);
        let response = operation.and_then(|op| op.response.as_ref());
        let contract = response.and_then(|rules| {
            rules
                .contract(parts.status)
                .map(|contract| (rules.warning, contract))
        });
        let bodyless = head
            || matches!(
                parts.status,
                Status::NO_CONTENT | Status::RESET_CONTENT | Status::NOT_MODIFIED
            );
        if let Some((warning, contract)) = contract
            && !contract
                .headers
                .check_response(&parts.headers, self.optimized)
        {
            if !warning {
                *issues = contract.headers.response_issues(&parts.headers);
            } else {
                self.warning.observed.fetch_add(1, Relaxed);
            }
        }
        if bodyless {
            if !issues.items.is_empty() {
                return Err(Failure::Validation);
            }
            // The headers stay as the backend wrote them, and nothing is added to them: only the body is
            // dropped. A 205 with no declared length is not given a `Content-Length: 0` of the gateway's own.
            return Ok(Response::from_parts(parts, full(Bytes::new())));
        }
        let budget = settings.blocking_buffer_budget_bytes;
        let validator = contract.and_then(|(warning, rules)| {
            rules
                .body
                .as_ref()
                .and_then(|body| Some((warning, body.select(&parts.headers)?)))
        });
        let body = if let Some((false, validator)) = validator {
            let coding = encoding(&parts.headers).ok_or(Failure::Encoding)?;
            let length = original
                .size_hint()
                .exact()
                .and_then(|n| usize::try_from(n).ok());
            if length.is_some_and(|n| n > rules.cap) {
                return Err(Failure::Buffer);
            }
            let (bytes, mut charge) = if coding == ContentEncoding::Gzip {
                compressed_body::gzip(
                    &mut original,
                    rules.cap,
                    &self.bytes,
                    budget,
                    self.gzip_direct_output,
                )
                .await?
            } else {
                let on_arrival = charged_on_arrival(length);
                let commitment = match length.filter(|_| on_arrival) {
                    Some(declared) => Some(
                        self.bytes
                            .commit_large(declared, budget, body_admission::Priority::Response)
                            .await
                            .ok_or_else(|| {
                                self.bytes.reject(body_admission::Reservation::ResponseWire)
                            })?,
                    ),
                    None => None,
                };
                let initial = if on_arrival {
                    0
                } else {
                    length.unwrap_or(rules.cap)
                };
                let mut wire = self
                    .bytes
                    .admit(initial, budget, body_admission::Priority::Response)
                    .await
                    .ok_or_else(|| self.bytes.reject(body_admission::Reservation::ResponseWire))?;
                self.bytes
                    .track(&mut wire, body_admission::Phase::ResponseInspect);
                let collected = if on_arrival {
                    collect_charged(
                        &mut original,
                        rules.cap,
                        Bytes::new(),
                        &self.bytes,
                        &mut wire,
                        budget,
                        body_admission::Reservation::ResponseWire,
                    )
                    .await
                } else {
                    collect_prefixed(
                        &mut original,
                        rules.cap,
                        self.optimized,
                        Bytes::new(),
                        self.body_buffers
                            .as_ref()
                            .filter(|_| coding == ContentEncoding::Identity),
                    )
                    .await
                };
                drop(commitment);
                let bytes = collected.map_err(|err| match err {
                    ReadError::Size => Failure::Buffer,
                    ReadError::Peer => Failure::Body,
                    ReadError::Budget => Failure::Budget,
                })?;
                // Without a declared length the whole cap was charged; the body keeps what it can hold.
                wire.shrink_to(collected_size(&bytes));
                match coding {
                    ContentEncoding::Identity => (bytes, wire),
                    // Decoded output is charged as it grows, waiting like the wire bytes, where
                    // it used to reserve the whole route cap at once or refuse with a 503.
                    coding => {
                        let decoded =
                            compressed_body::decode(coding, bytes, rules.cap, &self.bytes, budget)
                                .await;
                        drop(wire);
                        decoded?
                    }
                }
            };
            if let Err(reason) = check_body(validator, &bytes, self.optimized) {
                issues.append(explain(validator, &bytes, reason).await);
            }
            if !issues.items.is_empty() {
                return Err(Failure::Validation);
            }
            charge.enter(body_admission::Phase::ResponseForward);
            parts.headers.remove(header::CONTENT_ENCODING);
            parts
                .headers
                .insert(header::CONTENT_LENGTH, HeaderValue::from(bytes.len()));
            let bytes = Bytes::from_owner(ChargedBytes {
                bytes,
                _charge: charge,
            });
            if paced {
                paced_body::Paced::new(bytes, self.write_stall).boxed_unsync()
            } else {
                full(bytes)
            }
        } else {
            if !issues.items.is_empty() {
                return Err(Failure::Validation);
            }
            // Expose upstream data frames as they arrive, without admitting undeclared trailers.
            // A buffering proxy in front must relay this one as it arrives too; it may buffer
            // the complete, validated responses, which frees their budget bytes sooner.
            parts
                .headers
                .insert("x-accel-buffering", HeaderValue::from_static("no"));
            // A compressed answer the caller did not ask for is decoded as it streams, as the runtime
            // decodes it (`mayCarryEncoding` is false). One the caller did ask for is carried through
            // still encoded, with framing that describes it and `Vary` naming the request header it was
            // chosen by (spec data-plane-gateway, "Carry a compressed response through untouched").
            let body = match encoding(&parts.headers) {
                Some(coding) if coding != ContentEncoding::Identity && !carry => {
                    let body = compressed_body::DecodedDownload::new(original, coding, rules.cap)?;
                    parts.headers.remove(header::CONTENT_ENCODING);
                    parts.headers.remove(header::CONTENT_LENGTH);
                    body.boxed_unsync()
                }
                _ => {
                    if carry && parts.headers.contains_key(header::CONTENT_ENCODING) {
                        vary_accept_encoding(&mut parts.headers);
                    }
                    StreamDownload(original).boxed_unsync()
                }
            };
            match validator {
                Some((true, rule)) if !matches_media(&parts.headers, &["text/event-stream"]) => {
                    match self.observation(rule, rules, settings, &parts.headers) {
                        Some(observation) => observation.stream(body),
                        None => body,
                    }
                }
                _ => body,
            }
        };
        Ok(Response::from_parts(parts, body))
    }

    pub(super) async fn cache_response(
        &self,
        response: Response<Body>,
        cache: &Cache,
        rule: &CacheRule,
        key: CacheKey,
        cap: usize,
        budget: usize,
    ) -> Result<Response<Body>, Failure> {
        if !rule.accepts(response.status(), response.headers()) {
            return Ok(response);
        }
        match self
            .inspect_response(response, cap.min(rule.body_cap), budget)
            .await?
        {
            Inspection::Complete(mut parts, bytes) => {
                cache.put(key, rule, parts.status, &mut parts.headers, &bytes);
                Ok(Response::from_parts(parts, full(bytes)))
            }
            // Too large, or no budget to read it: the answer is streamed whole and not stored, and the
            // sample that would have been read is dropped and counted (the non-blocking
            // `readResumable` limit, `sampleDropped`).
            Inspection::Passthrough(response) => {
                self.warning.dropped.fetch_add(1, Relaxed);
                Ok(response)
            }
        }
    }

    async fn inspect_response(
        &self,
        response: Response<Body>,
        cap: usize,
        budget: usize,
    ) -> Result<Inspection, Failure> {
        let length = response
            .body()
            .size_hint()
            .exact()
            .and_then(|n| usize::try_from(n).ok());
        if length.is_some_and(|length| length > cap) {
            return Ok(Inspection::Passthrough(response));
        }
        let Some(mut charge) = self.bytes.try_charge(length.unwrap_or(cap), budget) else {
            return Ok(Inspection::Passthrough(response));
        };
        let (parts, mut body) = response.into_parts();
        let storage = if length.is_some() {
            body.collect().await.map_err(|_| Failure::Body)?.to_bytes()
        } else {
            let mut prefix = Vec::new();
            while let Some(frame) = body.frame().await {
                let frame = frame.map_err(|_| Failure::Body)?;
                let Ok(bytes) = frame.into_data() else {
                    continue;
                };
                if bytes.len() > cap - prefix.len() {
                    use futures_util::{StreamExt, stream};
                    let prefix = Bytes::from_owner(ChargedBytes {
                        bytes: prefix.into(),
                        _charge: charge,
                    });
                    let replay = stream::iter(
                        [prefix, bytes]
                            .into_iter()
                            .filter(|bytes| !bytes.is_empty())
                            .map(|bytes| Ok(Frame::data(bytes))),
                    );
                    let tail = stream::unfold(body, |mut body| async move {
                        body.frame().await.map(|frame| (frame, body))
                    });
                    return Ok(Inspection::Passthrough(Response::from_parts(
                        parts,
                        http_body_util::StreamBody::new(replay.chain(tail)).boxed_unsync(),
                    )));
                }
                let needed = prefix.len() + bytes.len();
                if needed > prefix.capacity() {
                    let capacity = prefix.capacity().saturating_mul(2).max(needed).min(cap);
                    prefix.reserve_exact(capacity - prefix.len());
                }
                prefix.extend_from_slice(&bytes);
            }
            charge.shrink_to(prefix.capacity());
            prefix.into()
        };
        Ok(Inspection::Complete(
            parts,
            Bytes::from_owner(ChargedBytes {
                bytes: storage,
                _charge: charge,
            }),
        ))
    }

    pub(super) async fn transform_response(
        &self,
        response: Response<Body>,
        transform: SoapTransform,
        cap: usize,
        budget: usize,
    ) -> Result<Response<Body>, Failure> {
        let Some(coding) = encoding(response.headers()) else {
            return Ok(response);
        };
        if response.body().is_end_stream() {
            return Ok(response);
        }
        let (mut parts, original) = match self.inspect_response(response, cap, budget).await? {
            Inspection::Complete(parts, bytes) => (parts, bytes),
            Inspection::Passthrough(response) => {
                self.warning.dropped.fetch_add(1, Relaxed);
                return Ok(response);
            }
        };
        let pool = self.bytes.clone();
        let coded = coding != ContentEncoding::Identity;
        // (bytes, transformed, decoded). A body that cannot be converted is sent as it was read
        // (gateway-qualification, "A body the transform cannot read"): decoded when it was coded, so its Content-Encoding is dropped with the decoding
        // the raw bytes as they arrived when the decoding itself failed.
        let (bytes, transformed, decoded_body) = tokio::task::spawn_blocking(move || {
            let decoded = if coding == ContentEncoding::Identity {
                original.clone()
            } else {
                let Some(charge) = pool.try_charge(cap, budget) else {
                    return (original, false, false);
                };
                let Some(_scratch) = pool.try_charge(coding.scratch(), budget) else {
                    return (original, false, false);
                };
                let Ok(bytes) = coding.decompress(&original, cap) else {
                    return (original, false, false);
                };
                Bytes::from_owner(ChargedBytes {
                    bytes,
                    _charge: charge,
                })
            };
            let length = decoded.len();
            let reserve = length
                .saturating_mul(8)
                .saturating_add(transform.elements.min(length / 4).saturating_mul(512));
            let Some(charge) = pool.try_charge(reserve, budget) else {
                return (decoded, false, coded);
            };
            let Some(converted) = transform
                .convert(&decoded)
                .and_then(|value| serde_json::to_vec(&value).ok())
                .filter(|bytes| bytes.len() <= cap)
            else {
                return (decoded, false, coded);
            };
            (
                Bytes::from_owner(ChargedBytes {
                    bytes: converted.into(),
                    _charge: charge,
                }),
                true,
                coded,
            )
        })
        .await
        .map_err(|_| Failure::Body)?;
        if transformed {
            parts.headers.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json; charset=utf-8"),
            );
            parts
                .headers
                .insert(header::CONTENT_LENGTH, HeaderValue::from(bytes.len()));
            parts.headers.remove(header::CONTENT_ENCODING);
            for name in ["etag", "content-md5", "content-digest"] {
                parts.headers.remove(name);
            }
        } else if decoded_body {
            parts
                .headers
                .insert(header::CONTENT_LENGTH, HeaderValue::from(bytes.len()));
            parts.headers.remove(header::CONTENT_ENCODING);
        }
        Ok(Response::from_parts(parts, full(bytes)))
    }

    /// `transform.reshape` (json_reshape.rs): a JSON answer whose status the unit names is read whole,
    /// edited and sent with its new length. Anything else — another media type, a body over the cap or
    /// the budget, one that is not JSON, or one whose `select` names nothing — goes as it was read,
    /// decoded when it had to be decoded to be read, as `transform_response` sends a body it cannot convert.
    /// A streamed produce answers one JSON object per record, a line each; the batch's caller gets
    /// them as one JSON array, in record order (kafka-rest-proxy, "A batch is one record per
    /// element"). Each element keeps its own `error_code`, so a 200 can carry a record that failed.
    /// Anything else — a refusal of the whole request, an encoded body, one too large to hold — is
    /// passed on as the REST Proxy sent it.
    pub(super) async fn kafka_batch_response(
        &self,
        response: Response<Body>,
        cap: usize,
        budget: usize,
    ) -> Result<Response<Body>, Failure> {
        if response.status() != Status::OK
            || response.body().is_end_stream()
            || encoding(response.headers()) != Some(ContentEncoding::Identity)
        {
            return Ok(response);
        }
        let (mut parts, original) = match self.inspect_response(response, cap, budget).await? {
            Inspection::Complete(parts, bytes) => (parts, bytes),
            Inspection::Passthrough(response) => {
                self.warning.dropped.fetch_add(1, Relaxed);
                return Ok(response);
            }
        };
        let lines: Vec<&[u8]> = original
            .split(|byte| *byte == b'\n')
            .map(<[u8]>::trim_ascii)
            .filter(|line| !line.is_empty())
            .collect();
        if lines
            .iter()
            .any(|line| serde_json::from_slice::<serde::de::IgnoredAny>(line).is_err())
        {
            return Ok(Response::from_parts(parts, full(original)));
        }
        let length = lines.iter().map(|line| line.len() + 1).sum::<usize>() + 1;
        let Some(charge) = self.bytes.try_charge(length, budget) else {
            return Ok(Response::from_parts(parts, full(original)));
        };
        let mut array = BytesMut::with_capacity(length);
        array.extend_from_slice(b"[");
        for (index, line) in lines.iter().enumerate() {
            if index > 0 {
                array.extend_from_slice(b",");
            }
            array.extend_from_slice(line);
        }
        array.extend_from_slice(b"]");
        drop(lines);
        let bytes = Bytes::from_owner(ChargedBytes {
            bytes: array.freeze(),
            _charge: charge,
        });
        parts.headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        parts
            .headers
            .insert(header::CONTENT_LENGTH, HeaderValue::from(bytes.len()));
        for name in ["etag", "content-md5", "content-digest"] {
            parts.headers.remove(name);
        }
        Ok(Response::from_parts(parts, full(bytes)))
    }

    pub(super) async fn reshape_response(
        &self,
        response: Response<Body>,
        reshape: Arc<json_reshape::Reshape>,
        cap: usize,
        budget: usize,
    ) -> Result<Response<Body>, Failure> {
        if !reshape.applies(response.status())
            || !matches_media(
                response.headers(),
                &["application/json", "application/*+json"],
            )
            || response.body().is_end_stream()
        {
            return Ok(response);
        }
        let Some(coding) = encoding(response.headers()) else {
            return Ok(response);
        };
        let (mut parts, original) = match self.inspect_response(response, cap, budget).await? {
            Inspection::Complete(parts, bytes) => (parts, bytes),
            Inspection::Passthrough(response) => {
                self.warning.dropped.fetch_add(1, Relaxed);
                return Ok(response);
            }
        };
        let pool = self.bytes.clone();
        let coded = coding != ContentEncoding::Identity;
        // (bytes, reshaped, decoded), as in `transform_response`.
        let (bytes, reshaped, decoded_body) = tokio::task::spawn_blocking(move || {
            let decoded = if coding == ContentEncoding::Identity {
                original.clone()
            } else {
                let Some(charge) = pool.try_charge(cap, budget) else {
                    return (original, false, false);
                };
                let Some(_scratch) = pool.try_charge(coding.scratch(), budget) else {
                    return (original, false, false);
                };
                let Ok(bytes) = coding.decompress(&original, cap) else {
                    return (original, false, false);
                };
                Bytes::from_owner(ChargedBytes {
                    bytes,
                    _charge: charge,
                })
            };
            // The parsed tree and the policy's literals are held while the edit runs: the literals are cloned
            // into the tree before anything is serialized, so they are charged with it (review 2026-12-11 §G4).
            let Some(working) = pool.try_charge(reshape.working_bytes(decoded.len()), budget)
            else {
                return (decoded, false, coded);
            };
            let Some(value) = serde_json::from_slice::<serde_json::Value>(&decoded)
                .ok()
                .and_then(|value| reshape.apply(value))
            else {
                return (decoded, false, coded);
            };
            // The writer stops at the cap, so an edited body that is too large is never built in full. The
            // window covers every byte it can reach; the body then keeps only a charge for the bytes it has.
            let Some(window) = pool.try_charge(cap, budget) else {
                return (decoded, false, coded);
            };
            let Some(edited) = json_reshape::to_capped_vec(&value, cap) else {
                return (decoded, false, coded);
            };
            drop(window);
            drop(value);
            drop(working);
            let Some(charge) = pool.try_charge(edited.len(), budget) else {
                return (decoded, false, coded);
            };
            (
                Bytes::from_owner(ChargedBytes {
                    bytes: edited.into(),
                    _charge: charge,
                }),
                true,
                coded,
            )
        })
        .await
        .map_err(|_| Failure::Body)?;
        if reshaped || decoded_body {
            parts
                .headers
                .insert(header::CONTENT_LENGTH, HeaderValue::from(bytes.len()));
            parts.headers.remove(header::CONTENT_ENCODING);
        }
        if reshaped {
            // The backend's validators described the body it sent, not this one.
            for name in ["etag", "content-md5", "content-digest"] {
                parts.headers.remove(name);
            }
        }
        Ok(Response::from_parts(parts, full(bytes)))
    }

    /// A generated tool's answer, read whole and turned into the MCP result (mcp-from-rest). A body too
    /// large to read, or one that arrived coded, cannot be turned into a result, so it is refused as a bad
    /// gateway: passing its bytes through would hand the client something it would misread as a result.
    pub(super) async fn mcp_result(
        &self,
        upstream: Response<Body>,
        id: &Value,
        cap: usize,
        budget: usize,
    ) -> Result<Response<Body>, Failure> {
        let (parts, bytes) = match self.inspect_response(upstream, cap, budget).await? {
            Inspection::Complete(parts, bytes) => (parts, bytes),
            Inspection::Passthrough(_) => return Err(Failure::Buffer),
        };
        if !matches!(encoding(&parts.headers), Some(ContentEncoding::Identity)) {
            return Err(Failure::Encoding);
        }
        let media = parts
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok());
        let reply = mcp_rest::tool_result(id, parts.status, media, &bytes).ok_or(Failure::Body)?;
        if reply.len() > cap {
            return Err(Failure::Buffer);
        }
        Ok(response(
            Status::OK,
            "application/json; charset=utf-8",
            Bytes::from(reply),
        ))
    }
}
