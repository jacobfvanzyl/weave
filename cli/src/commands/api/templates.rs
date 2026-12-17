use std::io::Read as _;
use std::process::ExitCode;

use anyhow::Context as _;
use anyhow::ensure;
use clap::Args;
use clap::Subcommand;
use serde_json::json;
use weave_remote::pairing::random_id;
use weave_thread_protocol::v2::DirectoryReply;
use weave_thread_protocol::v2::DirectoryRequest;
use weave_thread_protocol::v2::TemplateDefinition;

use super::call::Call;
use super::native::request;

#[derive(Args)]
pub struct Publish {
    /// Template definition as JSON. Use - for stdin. Never include credentials.
    #[arg(long)]
    file: String,
    /// Reuse only with the same definition and base revision.
    #[arg(long, default_value_t = format!("publish-{}", random_id(16)), hide_default_value = true)]
    key: String,
}

impl Publish {
    fn read(&self) -> anyhow::Result<TemplateDefinition> {
        let mut text = String::new();
        if self.file == "-" {
            std::io::stdin().read_to_string(&mut text)?;
        } else {
            text = std::fs::read_to_string(&self.file)?;
        }
        Ok(serde_json::from_str(&text)?)
    }
}

#[derive(Subcommand)]
pub enum Template {
    /// List published Template revisions.
    #[command(alias = "ls")]
    List,
    /// Inspect an exact revision, e.g. reviewer@2.
    Show { template: String },
    /// Publish the first revision.
    Create {
        name: String,
        #[command(flatten)]
        publish: Publish,
    },
    /// Publish a revision without changing any existing Thread.
    Revise {
        /// Exact current revision, e.g. reviewer@1.
        template: String,
        #[command(flatten)]
        publish: Publish,
    },
}

pub async fn command(command: Template) -> anyhow::Result<ExitCode> {
    let call = match command {
        Template::List => Call::TemplateList {},
        Template::Show { template } => Call::TemplateShow { template },
        Template::Create { name, publish } => Call::TemplateCreate {
            name,
            definition: publish.read()?,
            key: publish.key,
        },
        Template::Revise { template, publish } => {
            let (name, base) = template.rsplit_once('@').context("use name@version")?;
            Call::TemplateRevise {
                name: name.to_owned(),
                base: base.parse()?,
                definition: publish.read()?,
                key: publish.key,
            }
        }
    };
    execute(call).await
}

pub(super) async fn execute(call: Call) -> anyhow::Result<ExitCode> {
    let (query, expected) = match call {
        Call::TemplateList {} => {
            let DirectoryReply::Templates { refs } =
                request(DirectoryRequest::Templates {}).await?
            else {
                anyhow::bail!("expected Template revisions")
            };
            println!("{}", json!({"refs":refs}));
            return Ok(ExitCode::SUCCESS);
        }
        Call::TemplateShow { template } => (
            DirectoryRequest::Template {
                template: template.clone(),
            },
            template,
        ),
        Call::TemplateCreate {
            name,
            definition,
            key,
        } => {
            let id = format!("{name}@1");
            (
                DirectoryRequest::PublishTemplate {
                    name,
                    definition,
                    key,
                    base: 0,
                },
                id,
            )
        }
        Call::TemplateRevise {
            name,
            definition,
            base,
            key,
        } => {
            ensure!((1..999_999_999).contains(&base), "invalid base revision");
            let id = format!("{name}@{}", base + 1);
            (
                DirectoryRequest::PublishTemplate {
                    name,
                    definition,
                    key,
                    base,
                },
                id,
            )
        }
        _ => anyhow::bail!("expected a Template operation"),
    };
    let DirectoryReply::Template { version } = request(query).await? else {
        anyhow::bail!("expected Template revision")
    };
    ensure!(version.id == expected, "unexpected Template revision");
    println!("{}", serde_json::to_string(&version)?);
    Ok(ExitCode::SUCCESS)
}
