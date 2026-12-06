use std::convert::Infallible;

use bytes::Bytes;
use http_body_util::{BodyExt, Full, combinators::BoxBody};
use hyper::{Request, Response, body::Incoming, header, server::conn::http1, service::service_fn};
use hyper_util::{client::legacy::{Client, connect::HttpConnector}, rt::{TokioExecutor, TokioIo}};
use tokio::net::TcpListener;

type ProxyClient = Client<HttpConnector, Incoming>;
type TransportBody = BoxBody<Bytes, hyper::Error>;

async fn forward(mut req: Request<Incoming>, client: ProxyClient) -> Result<Response<TransportBody>, Infallible> {
    let path = req.uri().path_and_query().map_or("/", |value| value.as_str());
    *req.uri_mut() = format!("http://127.0.0.2:19083{path}").parse().expect("HTTP path from Hyper");
    req.headers_mut().insert(header::HOST, header::HeaderValue::from_static("127.0.0.2:19083"));
    req.headers_mut().remove(header::CONNECTION);
    Ok(match client.request(req).await {
        Ok(mut response) => {
            response.headers_mut().remove(header::CONNECTION);
            response.map(BodyExt::boxed)
        }
        Err(_) => Response::builder().status(502).body(
            Full::new(Bytes::from_static(b"upstream failure")).map_err(|error| match error {}).boxed()
        ).expect("valid static error response"),
    })
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> std::io::Result<()> {
    let listener = TcpListener::bind("127.0.0.1:19085").await?;
    let client = Client::builder(TokioExecutor::new()).build_http::<Incoming>();
    loop {
        let (socket, _) = listener.accept().await?;
        let client = client.clone();
        tokio::spawn(async move {
            let _ = http1::Builder::new().serve_connection(TokioIo::new(socket), service_fn(move |req| forward(req, client.clone()))).await;
        });
    }
}
