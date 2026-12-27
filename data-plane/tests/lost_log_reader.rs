//! The gateway's own process when nobody reads its output any more: what takes a container's log away
//! (its log helper killed, a pipe whose reader ended) must not take the gateway with it (2026-12-27).

use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    process::{Child, Command, Stdio},
    sync::mpsc,
    time::Duration,
};

const PATIENCE: Duration = Duration::from_secs(20);

struct Running(Child);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn free_port() -> u16 {
    let probe = TcpListener::bind("127.0.0.1:0").unwrap();
    probe.local_addr().unwrap().port()
}

#[test]
fn a_gateway_whose_log_nobody_reads_keeps_polling_and_answering() {
    let plane = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", plane.local_addr().unwrap());
    let port = free_port();
    let mut gateway = Running(
        Command::new(env!("CARGO_BIN_EXE_apim-gateway"))
            .env_clear()
            .env("GATEWAY_CP_URL", url)
            .env("GATEWAY_TOKEN", "a-token-of-this-test")
            .env("DP_BIND_IP", "127.0.0.1")
            .env("DP_PORT", port.to_string())
            .env("POLL_INTERVAL_SEC", "1")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let readers = (gateway.0.stdout.take(), gateway.0.stderr.take());

    let (polled, polls) = mpsc::channel();
    let (answer, answers) = mpsc::channel::<()>();
    std::thread::spawn(move || {
        // Another status every time: the gateway writes down a reason only when it is a new one.
        for status in 500.. {
            let Ok((mut socket, _)) = plane.accept() else {
                return;
            };
            let _ = socket.read(&mut [0; 16 * 1024]);
            if polled.send(()).is_err() || (status == 500 && answers.recv().is_err()) {
                return;
            }
            let _ = write!(
                socket,
                "HTTP/1.1 {status} Unavailable\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
            );
        }
    });

    polls.recv_timeout(PATIENCE).expect("the first poll");
    drop(readers);
    answer.send(()).unwrap();
    for poll in 2..=4 {
        polls
            .recv_timeout(PATIENCE)
            .unwrap_or_else(|_| panic!("poll {poll} never came: the control loop has stopped"));
    }

    let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
    client.set_read_timeout(Some(PATIENCE)).unwrap();
    client
        .write_all(b"GET /orders HTTP/1.1\r\nhost: gateway\r\nconnection: close\r\n\r\n")
        .unwrap();
    let mut answer = String::new();
    client.read_to_string(&mut answer).unwrap();
    assert!(answer.starts_with("HTTP/1.1 503"), "{answer}");
    assert!(gateway.0.try_wait().unwrap().is_none());
}
