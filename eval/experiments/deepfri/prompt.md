# Task: Design a scalability plan for DeepFRI protein function prediction

DeepFRI is a deep learning tool for predicting protein function using Gene Ontology (GO) terms. It uses a Graph Convolutional Network (GCN) that takes protein sequence and 3D contact maps as input. The tool is published in Nature Communications (2021) and widely used in structural biology.

## The Problem

DeepFRI was designed for single-protein or small-batch analysis. It needs to work at metagenomics scale — hundreds of thousands of proteins from environmental or clinical samples. Current limitations:

1. **Structure dependency**: The GCN requires protein 3D structure (contact maps). Not all proteins have experimentally determined or predicted structures. Computing structures de novo for hundreds of thousands of proteins is prohibitively expensive.

2. **Storage**: Storing large numbers of protein structures requires significant disk space. A scalable solution needs an efficient strategy for managing structural data.

3. **Inference speed**: The TensorFlow-based prediction pipeline is not optimized for batch processing at scale.

4. **Usability**: The tool requires manual setup and is not packaged for biologists. Target users are microbiome researchers accustomed to tools like EggNOG-mapper or HUMAnN — they expect `pip install && run` simplicity with a straightforward CLI.

5. **Interpretability**: Biologists distrust opaque AI predictions. A score without biological explanation is not useful in practice. The solution must address how predictions can be made interpretable — what biological features drive each prediction, and how can a biologist verify them?

6. **No workflow integration**: The tool does not fit into standard bioinformatics pipelines. It should work as a drop-in annotation step alongside existing tools.

## Scale target

Annotate 200K proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog.

## Existing codebase

The `DeepFRI/` directory contains the original DeepFRI source code. Examine the model architecture, prediction scripts, and data handling to ground your plan in the actual implementation.

## Hardware flexibility

The solution must support a range of execution environments:
- Minimal: a biologist's laptop with no GPU
- Full: a bioinformatician's workstation or HPC node with GPU access

## Include in your plan

- Architecture for handling proteins without known 3D structures at metagenomics scale
- Strategies for leveraging protein structures for novel microbial targets without de novo predictions
- Inference optimization for processing 200K+ proteins
- CLI and packaging design for biologist end-users
- Interpretability: how to make GCN predictions biologically meaningful and verifiable
- Integration with existing bioinformatics annotation workflows
- Modularity: the architecture should support future extension to protein-protein interaction features
- Testing and validation approach
- Resource requirements and performance targets for both minimal and full hardware configurations
