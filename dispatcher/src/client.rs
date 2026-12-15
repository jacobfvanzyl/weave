//! A typed client of the Dispatcher API, with inbox and clone progress notifications.

use weave_rpc::Builder;

use tokio::sync::mpsc;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use weave_host_client::Credentials;
use weave_host_protocol::Dispatcher;
use weave_host_protocol::DispatcherClient;
use weave_host_protocol::devices::Device;
use weave_host_protocol::devices::DevicePairedNotification;
use weave_host_protocol::devices::NewDevice;
use weave_host_protocol::dispatcher::DISPATCHER_PROTOCOL;
use weave_host_protocol::dispatcher::DispatcherChallengeRequest;
use weave_host_protocol::dispatcher::DispatcherHello;
use weave_host_protocol::dispatcher::DispatcherHelloRequest;
use weave_host_protocol::dispatcher::InboxChangedNotification;
use weave_host_protocol::dispatcher::ProjectCloneProgressNotification;
use weave_host_protocol::dispatcher::dispatcher_auth_message;
use weave_host_protocol::dispatcher::dispatcher_host_auth_message;
use weave_host_protocol::errors;
use weave_host_protocol::hello::Auth;
use weave_host_protocol::hello::ClientInfo;
use weave_rpc::ConnectionTo;
use weave_rpc::Error;
use weave_rpc::JsonRpcRequest;

pub struct DispatcherConnection {
    cx: ConnectionTo<Dispatcher>,
    hello: DispatcherHello,
    /// The devices that took this connection's pairing offers.
    paired: mpsc::UnboundedReceiver<Device>,
    inbox: mpsc::Receiver<()>,
    /// Progress notifications for in-flight `projects/clone` calls on this connection.
    clone_progress: Option<mpsc::UnboundedReceiver<ProjectCloneProgressNotification>>,
    shutdown: oneshot::Sender<()>,
    driver: JoinHandle<()>,
}

impl DispatcherConnection {
    /// Connect over `transport`, the Dispatcher's socket, as `client` and say hello.
    pub async fn connect(
        transport: weave_rpc::Transport,
        client: ClientInfo,
    ) -> Result<Self, Error> {
        Self::connect_with(transport, client, Credentials::Local).await
    }

    /// Connect over `transport` as `client` and say hello with `credentials`: on the
    /// WebSocket, a paired device signs the Dispatcher's challenge first, and with `host_id`
    /// checks it's the Dispatcher it paired with.
    pub async fn connect_with(
        transport: weave_rpc::Transport,
        client: ClientInfo,
        credentials: Credentials,
    ) -> Result<Self, Error> {
        let (cx_tx, cx_rx) = oneshot::channel();
        let (shutdown, shutdown_rx) = oneshot::channel::<()>();
        let (ended_tx, ended_rx) = oneshot::channel();
        let (paired_tx, paired) = mpsc::unbounded_channel();
        let (inbox_tx, inbox) = mpsc::channel(1);
        let (clone_tx, clone_progress) = mpsc::unbounded_channel();
        let driver = tokio::spawn(async move {
            let result = Builder::new(DispatcherClient)
                .on_receive_notification(move |notification: DevicePairedNotification, _cx| {
                    let _ = paired_tx.send(notification.device);
                    Ok(())
                })
                .on_receive_notification(move |_: InboxChangedNotification, _cx| {
                    // A single queued invalidation covers all changes until the next list.
                    let _ = inbox_tx.try_send(());
                    Ok(())
                })
                .on_receive_notification(
                    move |notification: ProjectCloneProgressNotification, _cx| {
                        let _ = clone_tx.send(notification);
                        Ok(())
                    },
                )
                .connect_with(transport, async move |cx: ConnectionTo<Dispatcher>| {
                    let closed = cx.clone();
                    let _ = cx_tx.send(cx);
                    tokio::select! {
                        _ = shutdown_rx => {}
                        () = closed.incoming_closed() => {}
                    }
                    Ok(())
                })
                .await;
            let _ = ended_tx.send(result);
        });
        let Ok(cx) = cx_rx.await else {
            let error = match ended_rx.await {
                Ok(Err(error)) => error,
                _ => Error::internal_error().data("the connection ended"),
            };
            return Err(error);
        };
        let hello = match auth(&cx, credentials).await {
            Ok(auth) => {
                cx.send_request(DispatcherHelloRequest {
                    protocol: DISPATCHER_PROTOCOL,
                    client,
                    auth,
                })
                .await
            }
            Err(error) => Err(error),
        };
        let hello = match hello {
            Ok(hello) => hello,
            Err(error) => {
                let _ = shutdown.send(());
                let _ = driver.await;
                return Err(error);
            }
        };
        Ok(Self {
            cx,
            hello,
            paired,
            inbox,
            clone_progress: Some(clone_progress),
            shutdown,
            driver,
        })
    }

    pub fn hello(&self) -> &DispatcherHello {
        &self.hello
    }

    /// The next device that takes one of this connection's `devices/offer`s; none once the
    /// connection ends.
    pub async fn paired(&mut self) -> Option<Device> {
        self.paired.recv().await
    }

    /// Refresh with inbox/list when this returns Some. None means the connection ended.
    pub async fn inbox_changed(&mut self) -> Option<()> {
        self.inbox.recv().await
    }

    /// Take the receiver for `projects/cloneProgress` notifications on this connection so it
    /// can be polled concurrently with [`Self::send`].
    pub fn take_clone_progress(
        &mut self,
    ) -> Option<mpsc::UnboundedReceiver<ProjectCloneProgressNotification>> {
        self.clone_progress.take()
    }

    /// Any request, answered when the Dispatcher answers.
    pub async fn send<Request: JsonRpcRequest>(
        &self,
        request: Request,
    ) -> Result<Request::Response, Error> {
        self.cx.send_request(request).await
    }

    pub async fn shutdown(self) {
        let _ = self.shutdown.send(());
        let _ = self.driver.await;
    }
}

/// What `credentials` say at hello, after the challenge a paired device signs.
async fn auth(
    cx: &ConnectionTo<Dispatcher>,
    credentials: Credentials,
) -> Result<Option<Auth>, Error> {
    Ok(match credentials {
        Credentials::Local => None,
        // Which the Dispatcher refuses: its word is for Hosts.
        Credentials::Dispatcher => Some(Auth::Dispatcher),
        Credentials::Pair {
            code,
            name,
            key,
            service,
        } => Some(Auth::Pair {
            code,
            device: NewDevice {
                name,
                public_key: key.jwk(),
                service,
            },
        }),
        Credentials::Device {
            device_id,
            key,
            host_id,
        } => {
            let challenge = cx.send_request(DispatcherChallengeRequest {}).await?;
            if host_id.is_some_and(|expected| expected != challenge.dispatcher_id) {
                return Err(errors::unauthenticated(
                    "another Dispatcher answers there now; pair with it again",
                ));
            }
            let message =
                dispatcher_auth_message(&challenge.dispatcher_id, &device_id, &challenge.nonce);
            let signature = key.sign(&message).map_err(|why| {
                Error::internal_error().data(format!("signing the challenge: {why}"))
            })?;
            Some(Auth::Device {
                device_id,
                signature,
            })
        }
        Credentials::Host {
            host_id,
            key,
            dispatcher_id,
        } => {
            let challenge = cx.send_request(DispatcherChallengeRequest {}).await?;
            if dispatcher_id.is_some_and(|expected| expected != challenge.dispatcher_id) {
                return Err(errors::unauthenticated(
                    "another Dispatcher answers there now than the one this computer's Host \
                     joined",
                ));
            }
            let message =
                dispatcher_host_auth_message(&challenge.dispatcher_id, &host_id, &challenge.nonce);
            let signature = key.sign(&message).map_err(|why| {
                Error::internal_error().data(format!("signing the challenge: {why}"))
            })?;
            Some(Auth::Host { host_id, signature })
        }
    })
}
