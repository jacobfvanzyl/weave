//! Select the same Dispatcher as native Threads for a paired device. Host
//! locations (ADR 0031) can belong to another Dispatcher. Keep each
//! catalog's last listing separate, including across changes of pairing.
//! See [`crate::commands::projects`] for commands.

use std::io::Write as _;
use std::path::PathBuf;

use anyhow::Context as _;
use anyhow::bail;
use serde::Deserialize;
use serde::Serialize;
use weave_dispatcher::client::DispatcherConnection;
use weave_dispatcher::paths::DIR_VARIABLE;
use weave_host_protocol::Timestamp;
use weave_host_protocol::dispatcher::ListHostsRequest;
use weave_host_protocol::dispatcher::ListProjectsRequest;
use weave_host_protocol::dispatcher::PROJECTS_FEATURE;
use weave_host_protocol::dispatcher::Project;

use crate::clock::ago;
use crate::clock::now_ms;
use crate::dispatcher;
use crate::paired;

/// A Host the Dispatcher knows, by its id and what it calls it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostName {
    pub(crate) host_id: String,
    pub(crate) name: String,
}

/// The Projects the Dispatcher listed, with what it calls its Hosts.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Listed {
    #[serde(default)]
    pub(crate) cloud: bool,
    pub(crate) projects: Vec<Project>,
    pub(crate) hosts: Vec<HostName>,
    /// When the Dispatcher gave them.
    pub(crate) listed_at: Timestamp,
    /// Kept from before because the Dispatcher didn't answer now, saying why.
    #[serde(skip)]
    pub(crate) offline: Option<String>,
}

impl Listed {
    /// What the Dispatcher calls the Host `host_id`, or its id when it doesn't know it.
    pub(crate) fn host_name<'a>(&'a self, host_id: &'a str) -> &'a str {
        self.hosts
            .iter()
            .find(|host| host.host_id == host_id)
            .map_or(host_id, |host| host.name.as_str())
    }

    /// The Project `by` names, by id or else name, ignoring case.
    pub(crate) fn find(&self, by: &str) -> anyhow::Result<&Project> {
        let folded = by.trim().to_lowercase();
        self.projects
            .iter()
            .find(|project| project.id == by)
            .or_else(|| {
                self.projects
                    .iter()
                    .find(|project| project.name.to_lowercase() == folded)
            })
            .with_context(|| format!("there's no Project {by}; `weave projects` lists them"))
    }

    /// For a list kept from before, a line saying how old it is and why: "The Dispatcher didn't
    /// answer, so these are the Projects it listed 3h ago (…)."
    pub(crate) fn note(&self, now: u64) -> Option<String> {
        self.offline.as_ref().map(|why| {
            format!(
                "The Dispatcher didn't answer, so these are the Projects it listed {} ago ({why}).",
                ago(now, self.listed_at)
            )
        })
    }

    /// Where `project` is, in a message: "on homelab (/home/jaco/odin) and mac (/Users/…)", or
    /// "nowhere: …".
    #[cfg(test)]
    pub(crate) fn whereabouts(&self, project: &Project) -> String {
        if project.locations.is_empty() {
            return "on no Host: those it was on have left the Dispatcher".to_owned();
        }
        let places: Vec<String> = project
            .locations
            .iter()
            .map(|location| {
                format!(
                    "{} ({})",
                    self.host_name(&location.host_id),
                    location.path.display()
                )
            })
            .collect();
        format!("on {}", places.join(" and "))
    }
}

/// Keep a device's Project list separate from Host locations. IDs are data,
/// never path components. A second pairing to the same service is a new scope.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum Catalog {
    Local,
    Host {
        dispatcher: String,
        host: String,
    },
    Device {
        dispatcher: String,
        device: String,
        paired_at: u64,
    },
}

impl Catalog {
    fn path(&self) -> anyhow::Result<Option<PathBuf>> {
        if std::env::var_os(DIR_VARIABLE).is_some_and(|dir| !dir.is_empty()) {
            return Ok(None);
        }
        // The previous projects.json has no provenance. It could belong to
        // any of these connections, so never consult it for a new request.
        let name = match self {
            Self::Local => "projects-local.json",
            Self::Host { .. } => "projects-host.json",
            Self::Device { .. } => "projects-device.json",
        };
        Ok(Some(paired::dir()?.join(name)))
    }

    fn decode(&self, bytes: &[u8]) -> Option<Listed> {
        let (scope, listed): (Self, Listed) = serde_json::from_slice(bytes).ok()?;
        (scope == *self).then_some(listed)
    }

    fn offline(&self, error: anyhow::Error) -> anyhow::Result<Listed> {
        let Some(mut listed) = self
            .path()?
            .and_then(|path| self.decode(&std::fs::read(path).ok()?))
        else {
            return Err(error);
        };
        listed.offline = Some(format!("{error:#}"));
        Ok(listed)
    }
}

/// Native commands prefer the local control socket and then the device
/// pairing. A Host may still be joined to a different Dispatcher. Its key
/// is only eligible when unpaired or explicitly listing Host locations.
async fn reach(
    host_locations: bool,
) -> anyhow::Result<(Catalog, anyhow::Result<DispatcherConnection>)> {
    let paths = dispatcher::paths()?;
    let here_error = match dispatcher::connect_here(&paths).await {
        Ok(connection) => return Ok((Catalog::Local, Ok(connection))),
        Err(error) => error,
    };
    if !host_locations && let Some(device) = dispatcher::remote_pairing()? {
        let catalog = Catalog::Device {
            dispatcher: device.dispatcher_id.clone(),
            device: device.device_id.as_str().to_owned(),
            paired_at: device.paired_at,
        };
        return Ok((catalog, paired::connect(&device).await));
    }
    if let Some((joined, url)) = dispatcher::joined_elsewhere()? {
        let catalog = Catalog::Host {
            dispatcher: joined.dispatcher_id.clone(),
            host: joined.host_id.clone(),
        };
        return Ok((catalog, dispatcher::connect_as_host(&joined, &url).await));
    }
    Ok((
        Catalog::Local,
        Err(here_error
            .context("No Project catalog is available here. Pair a device or join a Host.")),
    ))
}

pub(crate) async fn locations(
    host_locations: bool,
) -> anyhow::Result<(DispatcherConnection, Catalog)> {
    let (scope, reached) = reach(host_locations).await?;
    let connection = reached?;
    if connection.hello().offers("cloudProjectsV1") {
        connection.shutdown().await;
        bail!(
            "This command manages Host locations. Use 'weave projects --host-locations' to see those, or 'weave projects create' for a cloud Project."
        );
    }
    Ok((connection, scope))
}

pub(crate) async fn list(host_locations: bool) -> anyhow::Result<Listed> {
    let (scope, reached) = reach(host_locations).await?;
    let connection = match reached {
        Ok(connection) => connection,
        Err(error) => return scope.offline(error),
    };
    let listed = from(&connection).await;
    connection.shutdown().await;
    let listed = listed?;
    if let Err(error) = keep(&scope, &listed) {
        tracing::warn!(error = %format!("{error:#}"), "keeping the Projects for when the Dispatcher is away");
    }
    Ok(listed)
}

/// The Projects and Hosts `dispatcher` lists now.
pub(crate) async fn from(dispatcher: &DispatcherConnection) -> anyhow::Result<Listed> {
    offered(dispatcher)?;
    let projects = dispatcher.send(ListProjectsRequest {}).await?.projects;
    let hosts = dispatcher
        .send(ListHostsRequest {})
        .await?
        .hosts
        .into_iter()
        .map(|host| HostName {
            host_id: host.host_id,
            name: host.name,
        })
        .collect();
    Ok(Listed {
        cloud: dispatcher.hello().offers("cloudProjectsV1"),
        projects,
        hosts,
        listed_at: now_ms(),
        offline: None,
    })
}

/// Fail unless `dispatcher` keeps Projects, as one from before WVE-189 doesn't.
pub(crate) fn offered(dispatcher: &DispatcherConnection) -> anyhow::Result<()> {
    if dispatcher.hello().offers(PROJECTS_FEATURE) {
        return Ok(());
    }
    bail!(
        "the Dispatcher runs weave {}, from before it kept Projects: update weave where it runs",
        dispatcher.hello().version
    )
}

/// Keep this listing only for the authority that actually answered.
pub(crate) fn keep(scope: &Catalog, listed: &Listed) -> anyhow::Result<()> {
    let Some(path) = scope.path()? else {
        return Ok(());
    };
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    }
    let json = serde_json::to_vec_pretty(&(scope, listed))?;
    let temporary = path.with_extension(format!("{}.tmp", weave_remote::pairing::random_id(12)));
    let written = (|| {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(0o600);
        }
        let mut out = options.open(&temporary)?;
        out.write_all(&json)?;
        std::fs::rename(&temporary, &path)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    written.with_context(|| format!("writing {}", path.display()))
}
